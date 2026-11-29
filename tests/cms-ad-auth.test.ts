import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import worker from '../workers/cms-ad-auth/src/index.ts'
import {
  bindRequest,
  decodeInteger,
  encodeFilter,
  escapeFilterValue,
  integer,
  LdapError,
  ldapAuthenticate,
  ldapConfigFrom,
  octetString,
  parseAuthzId,
  parseMessage,
  readElement,
  searchRequest,
  tlv,
  unbindRequest,
  whoAmIRequest,
  type LdapConfig,
  type LdapSocket,
} from '../workers/cms-ad-auth/src/ldap.ts'
import {
  baseDn,
  countingLimiter,
  createFakeDirectory,
  describeFilter,
  editorGroupDn,
  editorGroupSam,
  flush,
  staffGroupDn,
  suffix,
  workerEnv,
  type FakeOptions,
  type FakeUser,
} from './cms-ad-auth-fixture.ts'

afterEach(() => {
  mock.timers.reset()
  mock.restoreAll()
})

const decoder = new TextDecoder()
const encoder = new TextEncoder()
const password = 'correct-horse'
const config: LdapConfig = {
  host: '192.0.2.10',
  port: 389,
  upnSuffix: suffix,
  baseDn,
  editorGroup: editorGroupSam,
}
const hexOf = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(' ')
const text = (value: string) => encoder.encode(value)

function elements(content: Uint8Array): ReturnType<typeof readElement>[] {
  const result: ReturnType<typeof readElement>[] = []
  for (let offset = 0; offset < content.length;) {
    const element = readElement(content, offset)
    result.push(element)
    offset = element.next
  }
  return result
}

function defaultUsers(): Record<string, FakeUser> {
  return {
    alice: { password, displayName: '架空 太郎', groups: [editorGroupDn] },
    hanako: { password, displayName: '架空 花子', groups: [staffGroupDn] },
    nobody: { password, displayName: '架空 無所属', groups: [] },
    noname: { password, groups: [editorGroupDn] },
    off: {
      password,
      displayName: '架空 無効',
      groups: [editorGroupDn],
      disabled: true,
    },
  }
}

// ---- BER encoding and decoding -----------------------------------------------

test('INTEGER は往復でき、最短の表現になり、範囲外を拒否する', () => {
  for (const value of [
    0, 1, 127, 128, 255, 256, 65535, 65536, 0x7fffffff, -1, -128, -129,
  ]) {
    assert.equal(decodeInteger(readElement(integer(value)).content), value)
  }
  assert.equal(hexOf(integer(128)), '02 02 00 80')
  assert.equal(hexOf(integer(0)), '02 01 00')
  assert.throws(() => integer(0x80000000), LdapError)
})

test('短い長さと長い長さの BER を符号化・復号できる', () => {
  for (const size of [0, 127, 128, 255, 256, 65535]) {
    assert.equal(
      readElement(octetString(new Uint8Array(size))).content.length,
      size,
    )
  }
  assert.equal(
    hexOf(octetString(new Uint8Array(200)).subarray(0, 3)),
    '04 81 c8',
  )
})

test('不定長・過大な長さ・切り詰め・高位タグの BER を拒否する', () => {
  for (const bytes of [
    [0x30, 0x80, 0x00, 0x00],
    [0x30, 0x84, 0, 0, 0, 1, 0],
    [0x30, 0x05, 0x02],
    [0x1f, 0x01, 0x00],
    [0x30],
  ]) {
    assert.throws(() => readElement(Uint8Array.from(bytes)), LdapError)
  }
})

test('BindRequest と UnbindRequest の正確なバイト列', () => {
  assert.equal(
    hexOf(bindRequest(1, 'a@b.c', 'pw')),
    '30 13 02 01 01 60 0e 02 01 03 04 05 61 40 62 2e 63 80 02 70 77',
  )
  assert.equal(hexOf(unbindRequest(5)), '30 05 02 01 05 42 00')
})

test('SearchRequest は subtree・sizeLimit・属性一覧・フィルタを含む', () => {
  const request = readElement(
    searchRequest(9, baseDn, '(sAMAccountName=alice)', ['objectGUID'], 2),
  )
  const id = readElement(request.content)
  const operation = readElement(request.content, id.next)
  assert.equal(decodeInteger(id.content), 9)
  assert.equal(operation.tag, 0x63)
  const fields = elements(operation.content)
  assert.equal(decoder.decode(fields[0]!.content), baseDn)
  assert.equal(decodeInteger(fields[1]!.content), 2)
  assert.equal(decodeInteger(fields[2]!.content), 0)
  assert.equal(decodeInteger(fields[3]!.content), 2)
  assert.equal(describeFilter(fields[6]!), '(sAMAccountName=alice)')
})

test('parseMessage は bind・done・reference・entry を解釈し、entry は DN を保持する', () => {
  const done = tlv(
    0x30,
    integer(4),
    tlv(0x65, integer(0, 0x0a), octetString(''), octetString('')),
  )
  assert.deepEqual(parseMessage(done), {
    id: 4,
    response: { type: 'done', resultCode: 0 },
  })
  const bind = tlv(
    0x30,
    integer(1),
    tlv(
      0x61,
      integer(49, 0x0a),
      octetString(''),
      octetString('ignored diagnostic'),
    ),
  )
  assert.deepEqual(parseMessage(bind), {
    id: 1,
    response: { type: 'bind', resultCode: 49 },
  })
  const entry = tlv(
    0x30,
    integer(2),
    tlv(
      0x64,
      octetString('CN=a,DC=b'),
      tlv(
        0x30,
        tlv(
          0x30,
          octetString('objectGUID'),
          tlv(0x31, octetString(Uint8Array.of(1, 2, 3))),
        ),
      ),
    ),
  )
  assert.deepEqual(parseMessage(entry), {
    id: 2,
    response: {
      type: 'entry',
      dn: 'CN=a,DC=b',
      attributes: new Map([['objectguid', [Uint8Array.of(1, 2, 3)]]]),
    },
  })
  assert.equal(
    parseMessage(
      tlv(0x30, integer(3), tlv(0x73, octetString('ldap://elsewhere'))),
    ).response.type,
    'reference',
  )
})

test('SearchResultEntry の objectName が OCTET STRING でなければ拒否する', () => {
  assert.throws(
    () => parseMessage(tlv(0x30, integer(2), tlv(0x64, integer(1), tlv(0x30)))),
    LdapError,
  )
})

test('ExtendedResponse は responseValue の有無と空の値を区別する', () => {
  const withValue = tlv(
    0x30,
    integer(5),
    tlv(
      0x78,
      integer(0, 0x0a),
      octetString(''),
      octetString(''),
      octetString(text('u:EXAMPLE\\alice'), 0x8b),
    ),
  )
  assert.deepEqual(parseMessage(withValue), {
    id: 5,
    response: {
      type: 'extended',
      resultCode: 0,
      value: text('u:EXAMPLE\\alice'),
    },
  })
  const empty = tlv(
    0x30,
    integer(6),
    tlv(
      0x78,
      integer(0, 0x0a),
      octetString(''),
      octetString(''),
      octetString(new Uint8Array(0), 0x8b),
    ),
  )
  assert.deepEqual(parseMessage(empty), {
    id: 6,
    response: { type: 'extended', resultCode: 0, value: new Uint8Array(0) },
  })
  const withoutValue = tlv(
    0x30,
    integer(7),
    tlv(0x78, integer(2, 0x0a), octetString(''), octetString('')),
  )
  assert.deepEqual(parseMessage(withoutValue), {
    id: 7,
    response: { type: 'extended', resultCode: 2, value: null },
  })
})

test('WhoAmI の要求は RFC 4532 の OID を requestName に持つ', () => {
  const bytes = whoAmIRequest(7)
  assert.equal(hexOf(bytes.subarray(0, 9)), '30 1e 02 01 07 77 19 80 17')
  assert.equal(decoder.decode(bytes.subarray(9)), '1.3.6.1.4.1.4203.1.11.3')
})

test('不正な LDAP メッセージを拒否する', () => {
  const good = tlv(
    0x30,
    integer(4),
    tlv(0x65, integer(0, 0x0a), octetString(''), octetString('')),
  )
  assert.throws(() => parseMessage(Uint8Array.from([...good, 0])), LdapError)
  assert.throws(
    () => parseMessage(good.subarray(0, good.length - 1)),
    LdapError,
  )
  assert.throws(() => parseMessage(tlv(0x31, integer(1))), LdapError)
  assert.throws(
    () =>
      parseMessage(
        tlv(
          0x30,
          integer(1),
          tlv(0x67, integer(0, 0x0a), octetString(''), octetString('')),
        ),
      ),
    LdapError,
  )
  assert.throws(
    () => parseMessage(tlv(0x30, integer(1), tlv(0x78, octetString('x')))),
    LdapError,
  )
  assert.throws(
    () => parseMessage(tlv(0x30, integer(1), tlv(0x65, octetString('x')))),
    LdapError,
  )
})

// ---- RFC 4515 filters and WhoAmI identities ----------------------------------

test('escapeFilterValue は特殊文字をエスケープする', () => {
  assert.equal(escapeFilterValue('a*(b)\\c\u0000'), 'a\\2a\\28b\\29\\5cc\\00')
  assert.equal(escapeFilterValue('plain.user-1'), 'plain.user-1')
})

test('注入された filter 構文は 1 つのリテラル値として扱う', () => {
  const hostile = '*)(objectClass=*))(|(cn=*'
  const encoded = readElement(
    encodeFilter(`(&(a=b)(sAMAccountName=${escapeFilterValue(hostile)}))`),
  )
  assert.equal(encoded.tag, 0xa0)
  const items = elements(encoded.content)
  assert.equal(items.length, 2)
  const value = readElement(
    items[1]!.content,
    readElement(items[1]!.content).next,
  )
  assert.equal(decoder.decode(value.content), hostile)
})

test('未エスケープ・未対応の filter 構文を拒否する', () => {
  for (const filter of [
    '(a=*)',
    '(a=x*y)',
    '(a=b)(c=d)',
    '(a=b',
    '(a>=1)',
    '(&)',
    '(a=\\zz)',
    'a=b',
    '(!(a=b)(c=d))',
  ]) {
    assert.throws(() => encodeFilter(filter), LdapError, filter)
  }
})

test('extensible match（InChain・bit-AND）を符号化する', () => {
  const element = readElement(
    encodeFilter('(memberOf:1.2.840.113556.1.4.1941:=CN=G\\5c,x,DC=a)'),
  )
  assert.equal(element.tag, 0xa9)
  assert.equal(
    describeFilter(element),
    '(memberOf:1.2.840.113556.1.4.1941:=CN=G\\,x,DC=a)',
  )
  assert.equal(
    describeFilter(
      readElement(
        encodeFilter('(!(userAccountControl:1.2.840.113556.1.4.803:=2))'),
      ),
    ),
    '(!(userAccountControl:1.2.840.113556.1.4.803:=2))',
  )
})

test('parseAuthzId は u: と dn: の形式を解釈する', () => {
  assert.deepEqual(parseAuthzId(text('u:EXAMPLE\\alice')), {
    kind: 'sam',
    sam: 'alice',
  })
  assert.deepEqual(parseAuthzId(text('u:alice')), { kind: 'sam', sam: 'alice' })
  assert.deepEqual(parseAuthzId(text('dn:CN=a,DC=b')), {
    kind: 'dn',
    dn: 'CN=a,DC=b',
  })
})

test('空の値は anonymous、空の名前と未対応の接頭辞は拒否する', () => {
  assert.deepEqual(parseAuthzId(new Uint8Array(0)), { kind: 'anonymous' })
  assert.deepEqual(parseAuthzId(null), { kind: 'anonymous' })
  for (const value of ['u:', 'dn:', 'u:EXAMPLE\\', 'x:y']) {
    assert.throws(() => parseAuthzId(text(value)), LdapError, value)
  }
})

// ---- Settings -----------------------------------------------------------------

const validSettings = {
  LDAP_HOST: '192.0.2.10',
  LDAP_PORT: '389',
  LDAP_UPN_SUFFIX: 'Example.Test',
  LDAP_BASE_DN: baseDn,
  LDAP_EDITOR_GROUP: editorGroupSam,
}

test('ldapConfigFrom は完全な設定を受理し、ポート省略時は 389 にする', () => {
  assert.deepEqual(ldapConfigFrom(validSettings), {
    host: '192.0.2.10',
    port: 389,
    upnSuffix: 'Example.Test',
    baseDn,
    editorGroup: editorGroupSam,
  })
  assert.equal(ldapConfigFrom({ ...validSettings, LDAP_PORT: '' })?.port, 389)
})

test('ldapConfigFrom は不正・欠落の設定で null を返す（ログインは閉じたまま）', () => {
  const cases: [string, Record<string, string | undefined>][] = [
    ['空のホスト', { LDAP_HOST: '' }],
    ['パスを含むホスト', { LDAP_HOST: 'dc.example.test/x' }],
    ['ポートを含むホスト', { LDAP_HOST: 'dc:389' }],
    ['ポート 0', { LDAP_PORT: '0' }],
    ['ポート範囲外', { LDAP_PORT: '65536' }],
    ['ポートが数字でない', { LDAP_PORT: '38a' }],
    ['空の suffix', { LDAP_UPN_SUFFIX: '' }],
    ['ドットのない suffix', { LDAP_UPN_SUFFIX: 'local' }],
    ['@ を含む suffix', { LDAP_UPN_SUFFIX: '@example.test' }],
    ['空の baseDn', { LDAP_BASE_DN: '' }],
    ['= を含まない baseDn', { LDAP_BASE_DN: 'example' }],
    ['制御文字を含む baseDn', { LDAP_BASE_DN: 'DC=a\n,DC=b' }],
    ['グループ名がない', { LDAP_EDITOR_GROUP: undefined }],
    ['グループ名に空白', { LDAP_EDITOR_GROUP: 'GP ACO' }],
    ['グループ名が長すぎる', { LDAP_EDITOR_GROUP: 'G'.repeat(65) }],
  ]
  for (const [label, change] of cases) {
    assert.equal(ldapConfigFrom({ ...validSettings, ...change }), null, label)
  }
})

// ---- ldapAuthenticate ---------------------------------------------------------

test('直接所属のユーザーは sAMAccountName と displayName を返し、想定どおりに検索する', async () => {
  const directory = createFakeDirectory({ users: defaultUsers() })
  assert.deepEqual(
    await ldapAuthenticate(directory.network, config, 'alice', password),
    {
      status: 'ok',
      username: 'alice',
      displayName: '架空 太郎',
    },
  )
  assert.deepEqual(directory.connections, ['192.0.2.10:389'])
  assert.deepEqual(directory.binds, [{ name: `alice@${suffix}`, password }])
  assert.equal(directory.whoAmIs, 1)
  assert.deepEqual(
    directory.searches.map((search) => search.sizeLimit),
    [2, 2, 2],
  )
  assert.deepEqual(
    directory.searches.map((search) => search.scope),
    [2, 2, 2],
  )
  assert.deepEqual(
    directory.searches.map((search) => search.baseDn),
    [baseDn, baseDn, baseDn],
  )
  assert.equal(
    directory.searches[0]!.filter,
    '(&(objectCategory=person)(objectClass=user)(sAMAccountName=alice)(!(userAccountControl:1.2.840.113556.1.4.803:=2)))',
  )
  assert.equal(
    directory.searches[1]!.filter,
    `(&(objectClass=group)(sAMAccountName=${editorGroupSam}))`,
  )
  assert.equal(
    directory.searches[2]!.filter,
    `(&(objectCategory=person)(objectClass=user)(sAMAccountName=alice)(memberOf:1.2.840.113556.1.4.1941:=${editorGroupDn}))`,
  )
  assert.equal(directory.unbinds, 1)
  assert.equal(directory.closed, 1)
})

test('GP-ACO-STAFF 経由の入れ子所属も許可する', async () => {
  const directory = createFakeDirectory({ users: defaultUsers() })
  assert.deepEqual(
    await ldapAuthenticate(directory.network, config, 'hanako', password),
    {
      status: 'ok',
      username: 'hanako',
      displayName: '架空 花子',
    },
  )
  assert.ok(
    directory.searches[2]!.filter.endsWith(
      `(memberOf:1.2.840.113556.1.4.1941:=${editorGroupDn}))`,
    ),
  )
})

test('displayName が無ければ username を表示名にする', async () => {
  const directory = createFakeDirectory({ users: defaultUsers() })
  assert.deepEqual(
    await ldapAuthenticate(directory.network, config, 'noname', password),
    {
      status: 'ok',
      username: 'noname',
      displayName: 'noname',
    },
  )
})

test('パスワード誤り・存在しないユーザーは invalid', async () => {
  const directory = createFakeDirectory({ users: defaultUsers() })
  assert.deepEqual(
    await ldapAuthenticate(
      directory.network,
      config,
      'alice',
      'wrong-password',
    ),
    {
      status: 'invalid',
    },
  )
  assert.deepEqual(
    await ldapAuthenticate(directory.network, config, 'missing', password),
    {
      status: 'invalid',
    },
  )
  assert.equal(directory.closed, 2)
})

test('無効アカウントは invalid（bind が通っても利用者検索は 0 件）', async () => {
  const directory = createFakeDirectory({ users: defaultUsers(), bindCode: 0 })
  assert.deepEqual(
    await ldapAuthenticate(directory.network, config, 'off', password),
    {
      status: 'invalid',
    },
  )
  assert.equal(directory.searches.length, 1)
  assert.ok(
    directory.searches[0]!.filter.includes(
      'userAccountControl:1.2.840.113556.1.4.803:=2',
    ),
  )
})

test('パスワードが正しくてもエディターグループに属さなければ forbidden', async () => {
  const directory = createFakeDirectory({ users: defaultUsers() })
  assert.deepEqual(
    await ldapAuthenticate(directory.network, config, 'nobody', password),
    {
      status: 'forbidden',
    },
  )
  assert.equal(directory.unbinds, 1)
})

test('形式不正・空パスワード・長すぎるパスワードはネットワークに触れない', async () => {
  const directory = createFakeDirectory({ users: defaultUsers() })
  const inputs: [string, string][] = [
    ['alice', ''],
    ['alice', 'x'.repeat(257)],
    ['', 'pw'],
    ['al ice', 'pw'],
    ['alice)(cn=*', 'pw'],
    ['a'.repeat(65), 'pw'],
    ['alice@example.test', 'pw'],
    ['日本語', 'pw'],
  ]
  for (const [username, value] of inputs) {
    assert.deepEqual(
      await ldapAuthenticate(directory.network, config, username, value),
      {
        status: 'invalid',
      },
    )
  }
  assert.equal(directory.connections.length, 0)
})

test('利用者検索が 1 件でなければ invalid（sizeLimitExceeded を含む）', async () => {
  const directory = createFakeDirectory({
    users: defaultUsers(),
    multipleMatches: true,
  })
  assert.deepEqual(
    await ldapAuthenticate(directory.network, config, 'alice', password),
    {
      status: 'invalid',
    },
  )
  assert.equal(directory.searches.length, 1)
})

const failures: [string, Partial<FakeOptions>][] = [
  ['サーバーが強い認証を要求する', { bindCode: 8 }],
  ['サーバーが利用不可', { bindCode: 52 }],
  ['メッセージ ID の不一致', { wrongMessageId: true }],
  ['接続失敗', { connectError: true }],
  ['巨大な応答', { oversizeAttribute: 70_000 }],
  ['WhoAmI の拒否', { whoAmI: 'unsupported' }],
  ['WhoAmI の未知の形式', { whoAmI: 'garbage' }],
  ['エディターグループが 0 件', { groupLookup: 'missing' }],
  ['エディターグループが 2 件', { groupLookup: 'duplicate' }],
  ['エディターグループの検索エラー', { groupLookup: 'error' }],
]

for (const [label, change] of failures) {
  test(`${label} は LdapError になり、パスワードや詳細を含まない`, async () => {
    const directory = createFakeDirectory({ users: defaultUsers(), ...change })
    const failure = await ldapAuthenticate(
      directory.network,
      config,
      'alice',
      password,
    ).catch((error) => error)
    assert.ok(failure instanceof LdapError, label)
    assert.equal(String(failure.message).includes(password), false)
    assert.equal(String(failure.message).includes('secret-host-detail'), false)
    if (!change.connectError) assert.equal(directory.closed, 1)
  })
}

test('3 バイトずつ分割された応答を組み立てて判定する', async () => {
  const directory = createFakeDirectory({ users: defaultUsers(), chunkSize: 3 })
  assert.deepEqual(
    await ldapAuthenticate(directory.network, config, 'alice', password),
    {
      status: 'ok',
      username: 'alice',
      displayName: '架空 太郎',
    },
  )
})

test('グループ DN の特殊文字は memberOf フィルタ内でエスケープされる', async () => {
  const group = 'CN=Crm*Admins\\x,OU=Groups,DC=example,DC=test'
  const directory = createFakeDirectory({
    users: { ...defaultUsers(), alice: { password, groups: [group] } },
    editorGroupDn: group,
  })
  assert.deepEqual(
    await ldapAuthenticate(directory.network, config, 'alice', password),
    {
      status: 'ok',
      username: 'alice',
      displayName: 'alice',
    },
  )
  assert.ok(directory.searches[2]!.filter.endsWith(`:=${group}))`))
})

function takeoverUsers(): Record<string, FakeUser> {
  return {
    alice: {
      password,
      displayName: '架空 太郎',
      groups: [],
      upn: `boss@${suffix}`,
    },
    boss: {
      password: 'boss-password',
      displayName: '架空 管理',
      groups: [editorGroupDn],
      upn: `different-boss-upn@${suffix}`,
    },
  }
}

test('別アカウントの UPN を名乗っても他人として判定されない（回帰）', async () => {
  const directory = createFakeDirectory({ users: takeoverUsers() })
  // boss@suffix is alice's explicit UPN, so the bind succeeds as alice. The lookup must follow alice, not sAMAccountName=boss.
  assert.deepEqual(
    await ldapAuthenticate(directory.network, config, 'boss', password),
    {
      status: 'invalid',
    },
  )
  assert.equal(
    directory.searches.some((search) => search.filter.includes('memberOf')),
    false,
  )
  assert.equal(
    directory.searches.some((search) =>
      search.filter.includes('objectClass=group'),
    ),
    false,
  )
})

test('UPN 乗っ取りの組み合わせでも、boss の判定は成立せず alice 自身は forbidden', async () => {
  const directory = createFakeDirectory({ users: takeoverUsers() })
  // boss@suffix is alice's UPN, so boss's own password does not bind.
  assert.deepEqual(
    await ldapAuthenticate(directory.network, config, 'boss', 'boss-password'),
    {
      status: 'invalid',
    },
  )
  // alice@suffix falls back to sAMAccountName alice: her own account, which is not in the editor group.
  assert.deepEqual(
    await ldapAuthenticate(directory.network, config, 'alice', password),
    {
      status: 'forbidden',
    },
  )
})

test('sAMAccountName と異なる UPN で入力された名前は invalid', async () => {
  const directory = createFakeDirectory({
    users: {
      ...defaultUsers(),
      flast: { password, groups: [editorGroupDn], upn: `first.last@${suffix}` },
    },
  })
  assert.deepEqual(
    await ldapAuthenticate(directory.network, config, 'first.last', password),
    {
      status: 'invalid',
    },
  )
  assert.equal(directory.whoAmIs, 1)
  assert.equal(directory.searches.length, 1)
  assert.ok(directory.searches[0]!.filter.includes('(sAMAccountName=flast)'))
})

test('WhoAmI の DN（大文字小文字が異なっても baseDn 配下）を基底に 1 件を読む', async () => {
  const dn = 'CN=alice,CN=Users,DC=EXAMPLE,DC=TEST'
  const directory = createFakeDirectory({
    users: defaultUsers(),
    whoAmI: { dn },
  })
  assert.deepEqual(
    await ldapAuthenticate(directory.network, config, 'alice', password),
    {
      status: 'ok',
      username: 'alice',
      displayName: '架空 太郎',
    },
  )
  assert.deepEqual(
    directory.searches.map((search) => [search.baseDn, search.scope]),
    [
      [dn, 0],
      [baseDn, 2],
      [dn, 0],
    ],
  )
  assert.equal(
    directory.searches[0]!.filter,
    '(&(objectCategory=person)(objectClass=user)(!(userAccountControl:1.2.840.113556.1.4.803:=2)))',
  )
})

test('WhoAmI の DN が baseDn の外なら検索せず invalid', async () => {
  const directory = createFakeDirectory({
    users: defaultUsers(),
    whoAmI: { dn: 'CN=alice,CN=Users,DC=other,DC=local' },
  })
  assert.deepEqual(
    await ldapAuthenticate(directory.network, config, 'alice', password),
    {
      status: 'invalid',
    },
  )
  assert.equal(directory.searches.length, 0)
})

test('WhoAmI が匿名なら検索せず invalid', async () => {
  const directory = createFakeDirectory({
    users: defaultUsers(),
    whoAmI: 'empty',
  })
  assert.deepEqual(
    await ldapAuthenticate(directory.network, config, 'alice', password),
    {
      status: 'invalid',
    },
  )
  assert.equal(directory.searches.length, 0)
})

test('全体の期限 10 秒で LdapError になり、ソケットを閉じる', async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  const directory = createFakeDirectory({ users: defaultUsers(), hang: true })
  const pending = ldapAuthenticate(
    directory.network,
    config,
    'alice',
    password,
  ).catch((error) => error)
  mock.timers.tick(9_999)
  await flush()
  assert.equal(directory.closed, 0)
  mock.timers.tick(1)
  const failure = await pending
  assert.ok(failure instanceof LdapError)
  assert.equal(directory.closed, 1)
})

test('期限切れの後に遅れて届いたソケットも閉じる', async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  let deliver!: (socket: LdapSocket) => void
  const network = {
    connect: () =>
      new Promise<LdapSocket>((resolve) => {
        deliver = resolve
      }),
  }
  const pending = ldapAuthenticate(network, config, 'alice', password).catch(
    (error) => error,
  )
  mock.timers.tick(10_000)
  const failure = await pending
  assert.ok(failure instanceof LdapError)
  let closed = 0
  deliver({
    readable: new ReadableStream<Uint8Array>(),
    writable: new WritableStream<Uint8Array>(),
    close: () => {
      closed++
    },
  })
  await flush()
  assert.equal(closed, 1)
})

test('接続が途中で閉じられたら LdapError', async () => {
  const closing = {
    connect: () => ({
      readable: new ReadableStream<Uint8Array>({
        start: (controller) => controller.close(),
      }),
      writable: new WritableStream<Uint8Array>(),
      close: () => undefined,
    }),
  }
  const failure = await ldapAuthenticate(
    closing,
    config,
    'alice',
    password,
  ).catch((error) => error)
  assert.ok(failure instanceof LdapError)
})

test('成功・拒否・失敗のどの経路でもソケットは 1 回だけ閉じられる', async () => {
  const scenarios: [string, string, string, Partial<FakeOptions>][] = [
    ['ok', 'alice', password, {}],
    ['invalid', 'alice', 'wrong-password', {}],
    ['forbidden', 'nobody', password, {}],
    ['LdapError', 'alice', password, { bindCode: 52 }],
  ]
  for (const [label, username, value, change] of scenarios) {
    const directory = createFakeDirectory({ users: defaultUsers(), ...change })
    await ldapAuthenticate(directory.network, config, username, value).catch(
      () => undefined,
    )
    assert.equal(directory.closed, 1, label)
  }
})

// ---- Worker fetch -------------------------------------------------------------

function post(body: unknown): Request {
  return new Request('https://cms-ad-auth.internal/authenticate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

test('POST /authenticate: 正しい認証は 200 と username・displayName を返し、パスワードを含まない', async () => {
  const directory = createFakeDirectory({ users: defaultUsers() })
  const response = await worker.fetch(
    post({ username: 'alice', password, clientIp: '198.51.100.7' }),
    workerEnv(directory),
  )
  const bodyText = await response.text()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Cache-Control'), 'no-store')
  assert.deepEqual(JSON.parse(bodyText), {
    ok: true,
    username: 'alice',
    displayName: '架空 太郎',
  })
  assert.equal(bodyText.includes(password), false)
})

test('パスワード誤りは 401 invalid、グループ非所属は 403 forbidden', async () => {
  const directory = createFakeDirectory({ users: defaultUsers() })
  const invalid = await worker.fetch(
    post({ username: 'alice', password: 'wrong' }),
    workerEnv(directory),
  )
  assert.equal(invalid.status, 401)
  assert.deepEqual(await invalid.json(), { ok: false, reason: 'invalid' })
  const forbidden = await worker.fetch(
    post({ username: 'nobody', password }),
    workerEnv(directory),
  )
  assert.equal(forbidden.status, 403)
  assert.deepEqual(await forbidden.json(), { ok: false, reason: 'forbidden' })
})

test('LDAP 障害は 503 unavailable で、console.warn は固定文言のみ（パスワード・詳細を含まない）', async () => {
  const warn = mock.method(console, 'warn', () => undefined)
  const directory = createFakeDirectory({
    users: defaultUsers(),
    connectError: true,
  })
  const response = await worker.fetch(
    post({ username: 'alice', password }),
    workerEnv(directory),
  )
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), { ok: false, reason: 'unavailable' })
  assert.equal(warn.mock.callCount(), 1)
  const logged = warn.mock.calls
    .map((call) => call.arguments.map(String).join(' '))
    .join('\n')
  assert.equal(logged.includes(password), false)
  assert.equal(logged.includes('secret-host-detail'), false)
})

test('GET は 405、別パスは 404。どちらも Cache-Control は no-store で接続しない', async () => {
  const directory = createFakeDirectory({ users: defaultUsers() })
  const env = workerEnv(directory)
  const get = await worker.fetch(
    new Request('https://cms-ad-auth.internal/authenticate'),
    env,
  )
  assert.equal(get.status, 405)
  assert.equal(get.headers.get('Allow'), 'POST')
  assert.equal(get.headers.get('Cache-Control'), 'no-store')
  assert.deepEqual(await get.json(), { ok: false, reason: 'invalid' })
  const other = await worker.fetch(
    new Request('https://cms-ad-auth.internal/other', {
      method: 'POST',
      body: '{}',
    }),
    env,
  )
  assert.equal(other.status, 404)
  assert.equal(other.headers.get('Cache-Control'), 'no-store')
  assert.equal(directory.connections.length, 0)
})

test('本文が 4 KiB を超える・JSON でない・型が不正なら 401 で接続しない', async () => {
  const directory = createFakeDirectory({ users: defaultUsers() })
  const env = workerEnv(directory)
  const bodies = [
    post({ username: 'alice', password: 'x'.repeat(5000) }),
    post('{not json'),
    post(['alice', password]),
    post('null'),
    post({ username: 1, password }),
    post({ username: 'alice', password: null }),
    post({ username: 'alice', password, clientIp: 42 }),
  ]
  for (const request of bodies) {
    const response = await worker.fetch(request, env)
    assert.equal(response.status, 401)
    assert.deepEqual(await response.json(), { ok: false, reason: 'invalid' })
  }
  assert.equal(directory.connections.length, 0)
})

test('利用者名は大文字小文字を区別せず 5 回まで。6 回目は 429 で接続しない', async () => {
  const directory = createFakeDirectory({ users: defaultUsers() })
  const env = workerEnv(directory)
  const statuses: number[] = []
  for (const username of ['alice', 'ALICE', 'Alice', 'alice', 'alice']) {
    const response = await worker.fetch(
      post({ username, password, clientIp: '198.51.100.7' }),
      env,
    )
    statuses.push(response.status)
  }
  assert.deepEqual(statuses, [200, 200, 200, 200, 200])
  const blocked = await worker.fetch(
    post({ username: 'aLiCe', password, clientIp: '198.51.100.7' }),
    env,
  )
  assert.equal(blocked.status, 429)
  assert.deepEqual(await blocked.json(), { ok: false, reason: 'rate_limited' })
  assert.equal(directory.connections.length, 5)
})

test('同じ IP からは 20 回まで。21 回目は利用者名に関係なく 429', async () => {
  const directory = createFakeDirectory({ users: defaultUsers() })
  const env = workerEnv(directory)
  for (let index = 1; index <= 20; index++) {
    const response = await worker.fetch(
      post({
        username: `user${index}`,
        password: 'wrong-password',
        clientIp: '198.51.100.9',
      }),
      env,
    )
    assert.equal(response.status, 401)
  }
  const blocked = await worker.fetch(
    post({ username: 'alice', password, clientIp: '198.51.100.9' }),
    env,
  )
  assert.equal(blocked.status, 429)
  assert.equal(directory.connections.length, 20)
})

test('形式不正の利用者名は制限を消費せず 401 invalid', async () => {
  const ipLimit = countingLimiter(20)
  const userLimit = countingLimiter(5)
  const env = workerEnv(createFakeDirectory({ users: defaultUsers() }), {
    LOGIN_IP_LIMIT: ipLimit,
    LOGIN_USER_LIMIT: userLimit,
  })
  const response = await worker.fetch(
    post({ username: 'al ice', password }),
    env,
  )
  assert.equal(response.status, 401)
  assert.equal(ipLimit.keys.length, 0)
  assert.equal(userLimit.keys.length, 0)
})

test('clientIp が無い・形式不正なら共通の "unknown" バケットに入る', async () => {
  const ipLimit = countingLimiter(20)
  const env = workerEnv(createFakeDirectory({ users: defaultUsers() }), {
    LOGIN_IP_LIMIT: ipLimit,
  })
  await worker.fetch(post({ username: 'alice', password }), env)
  await worker.fetch(
    post({ username: 'alice', password, clientIp: 'x'.repeat(46) }),
    env,
  )
  await worker.fetch(
    post({ username: 'alice', password, clientIp: 'not-an-ip' }),
    env,
  )
  await worker.fetch(
    post({ username: 'alice', password, clientIp: '203.0.113.5' }),
    env,
  )
  assert.deepEqual(ipLimit.keys, [
    'unknown',
    'unknown',
    'unknown',
    '203.0.113.5',
  ])
})

test('ratelimit バインディングの欠落・例外は 503 で、LDAP に接続しない', async () => {
  const cases: Record<string, unknown>[] = [
    { LOGIN_USER_LIMIT: undefined },
    { LOGIN_IP_LIMIT: undefined },
    {
      LOGIN_USER_LIMIT: {
        limit: async () => {
          throw new Error('limiter unavailable')
        },
      },
    },
  ]
  for (const overrides of cases) {
    const directory = createFakeDirectory({ users: defaultUsers() })
    const response = await worker.fetch(
      post({ username: 'alice', password }),
      workerEnv(directory, overrides),
    )
    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), {
      ok: false,
      reason: 'unavailable',
    })
    assert.equal(directory.connections.length, 0)
  }
})

test('設定不足・AD_NETWORK の不備は 503 で、制限にも接続にも触れない', async () => {
  const directory = createFakeDirectory({ users: defaultUsers() })
  const userLimit = countingLimiter(5)
  const cases: Record<string, unknown>[] = [
    { LDAP_EDITOR_GROUP: undefined, LOGIN_USER_LIMIT: userLimit },
    { AD_NETWORK: undefined, LOGIN_USER_LIMIT: userLimit },
    { AD_NETWORK: {}, LOGIN_USER_LIMIT: userLimit },
  ]
  for (const overrides of cases) {
    const response = await worker.fetch(
      post({ username: 'alice', password }),
      workerEnv(directory, overrides),
    )
    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), {
      ok: false,
      reason: 'unavailable',
    })
  }
  assert.equal(directory.connections.length, 0)
  assert.equal(userLimit.keys.length, 0)
})

test('secret 未設定（LDAP_HOST・LDAP_BASE_DN・LDAP_UPN_SUFFIX が欠落・空）は安全に失敗し、制限にも接続にも触れない', async () => {
  const directory = createFakeDirectory({ users: defaultUsers() })
  const userLimit = countingLimiter(5)
  const cases: Record<string, unknown>[] = [
    { LDAP_HOST: undefined, LOGIN_USER_LIMIT: userLimit },
    { LDAP_BASE_DN: undefined, LOGIN_USER_LIMIT: userLimit },
    { LDAP_UPN_SUFFIX: undefined, LOGIN_USER_LIMIT: userLimit },
    { LDAP_HOST: '', LOGIN_USER_LIMIT: userLimit },
    { LDAP_BASE_DN: '', LOGIN_USER_LIMIT: userLimit },
    { LDAP_UPN_SUFFIX: '', LOGIN_USER_LIMIT: userLimit },
  ]
  for (const overrides of cases) {
    const response = await worker.fetch(
      post({ username: 'alice', password }),
      workerEnv(directory, overrides),
    )
    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), {
      ok: false,
      reason: 'unavailable',
    })
  }
  assert.equal(directory.connections.length, 0)
  assert.equal(userLimit.keys.length, 0)
})
