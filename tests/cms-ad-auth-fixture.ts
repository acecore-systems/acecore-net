import {
  decodeInteger,
  integer,
  octetString,
  readElement,
  tlv,
  type LdapNetwork,
} from '../workers/cms-ad-auth/src/ldap.ts'

// Synthetic Samba AD DC. Every name, address and password below is fictional.
export const suffix = 'example.local'
export const baseDn = 'DC=example,DC=local'
export const editorGroupSam = 'GP-ACO-ADMIN'
export const editorGroupDn = 'CN=GP-ACO-ADMIN,OU=Groups,DC=example,DC=local'
export const staffGroupSam = 'GP-ACO-STAFF'
export const staffGroupDn = 'CN=GP-ACO-STAFF,OU=Groups,DC=example,DC=local'

const decoder = new TextDecoder()
const encoder = new TextEncoder()
const IN_CHAIN_OID = '1.2.840.113556.1.4.1941'
const BIT_AND_FILTER = 'userAccountControl:1.2.840.113556.1.4.803:=2'
// Group nesting: GP-ACO-STAFF is a member of GP-ACO-ADMIN.
const groupParents: Record<string, string[]> = {
  [staffGroupDn.toLowerCase()]: [editorGroupDn.toLowerCase()],
}

/** The users map key is the sAMAccountName. `upn` is an explicit userPrincipalName; without it the account answers to `<sam>@suffix`. `groups` are direct memberships (DNs). */
export interface FakeUser {
  password: string
  displayName?: string
  disabled?: boolean
  groups: string[]
  upn?: string
}

export interface FakeOptions {
  users: Record<string, FakeUser>
  /** Replace the bind result code for every bind (for example 8 = strongerAuthRequired). */
  bindCode?: number
  /** Return responses with a message ID other than the request's. */
  wrongMessageId?: boolean
  /** Never respond: exercises the overall deadline. */
  hang?: boolean
  /** Deliver responses in chunks of this many bytes. */
  chunkSize?: number
  /** Add this many bytes of padding to the user entry in one message. */
  oversizeAttribute?: number
  /** connect() rejects with an error that carries host detail. */
  connectError?: boolean
  /** Two accounts match the user search (sizeLimitExceeded). */
  multipleMatches?: boolean
  /** Editor group lookup: normal, no entry, two entries (sizeLimitExceeded), or a search error. */
  groupLookup?: 'normal' | 'missing' | 'duplicate' | 'error'
  /** DN answered for the editor group. Defaults to editorGroupDn. */
  editorGroupDn?: string
  /** WhoAmI answer. Default 'sam': the account the bind authenticated as, as u:EXAMPLE\sam. */
  whoAmI?: 'sam' | 'dn' | 'empty' | 'unsupported' | 'garbage' | { dn: string }
}

export interface FakeDirectory {
  network: LdapNetwork
  connections: string[]
  binds: { name: string; password: string }[]
  searches: {
    baseDn: string
    sizeLimit: number
    scope: number
    filter: string
  }[]
  whoAmIs: number
  unbinds: number
  closed: number
  options: FakeOptions
}

function children(content: Uint8Array) {
  const result = []
  for (let offset = 0; offset < content.length;) {
    const element = readElement(content, offset)
    result.push(element)
    offset = element.next
  }
  return result
}

/** Render a BER search filter back into RFC 4515-like text so tests can assert its shape. */
export function describeFilter(
  element: ReturnType<typeof readElement>,
): string {
  const parts = children(element.content)
  if (element.tag === 0xa0 || element.tag === 0xa1)
    return `(${element.tag === 0xa0 ? '&' : '|'}${parts.map(describeFilter).join('')})`
  if (element.tag === 0xa2) return `(!${describeFilter(parts[0]!)})`
  if (element.tag === 0xa3)
    return `(${decoder.decode(parts[0]!.content)}=${decoder.decode(parts[1]!.content)})`
  if (element.tag === 0xa9) {
    const by = (tag: number) =>
      decoder.decode(
        parts.find((part) => part.tag === tag)?.content ?? new Uint8Array(0),
      )
    return `(${by(0x82)}:${by(0x81)}:=${by(0x83)})`
  }
  throw new Error(`Unexpected filter tag ${element.tag}`)
}

export const guidHex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')

const result = (
  id: number,
  tag: number,
  code: number,
  ...extra: Uint8Array[]
) =>
  tlv(
    0x30,
    integer(id),
    tlv(tag, integer(code, 0x0a), octetString(''), octetString(''), ...extra),
  )
const attribute = (name: string, values: Uint8Array[]) =>
  tlv(
    0x30,
    octetString(name),
    tlv(0x31, ...values.map((value) => octetString(value))),
  )
const entry = (id: number, dn: string, attributes: Uint8Array[]) =>
  tlv(0x30, integer(id), tlv(0x64, octetString(dn), tlv(0x30, ...attributes)))

/** Transitive group closure of a user's direct groups, lower-cased. */
function memberships(direct: string[]): Set<string> {
  const seen = new Set<string>()
  const queue = direct.map((group) => group.toLowerCase())
  while (queue.length > 0) {
    const group = queue.pop()!
    if (seen.has(group)) continue
    seen.add(group)
    queue.push(...(groupParents[group] ?? []))
  }
  return seen
}

/** WhoAmI answer text for a bind that authenticated as `bound` (null = anonymous). */
function whoAmIText(
  mode: NonNullable<FakeOptions['whoAmI']>,
  bound: string | null,
): string {
  if (bound === null || mode === 'empty') return ''
  if (mode === 'dn') return `dn:CN=${bound},CN=Users,${baseDn}`
  if (mode === 'garbage') return 'x:something'
  if (typeof mode === 'object') return `dn:${mode.dn}`
  return `u:EXAMPLE\\${bound}`
}

export function createFakeDirectory(options: FakeOptions): FakeDirectory {
  const directory: FakeDirectory = {
    network: undefined as unknown as LdapNetwork,
    connections: [],
    binds: [],
    searches: [],
    whoAmIs: 0,
    unbinds: 0,
    closed: 0,
    options,
  }
  // sAMAccountName lookups are case-insensitive, as in AD.
  const accountKey = (name: string): string | undefined =>
    Object.keys(options.users).find(
      (key) => key.toLowerCase() === name.toLowerCase(),
    )
  // Samba order: an explicit userPrincipalName wins; only when no explicit UPN carries the name is `<sam>@suffix` used.
  const resolveBind = (name: string): string | null => {
    const explicit = Object.keys(options.users).find(
      (sam) => options.users[sam]!.upn?.toLowerCase() === name.toLowerCase(),
    )
    if (explicit !== undefined) return explicit
    const tail = `@${suffix}`
    if (!name.toLowerCase().endsWith(tail)) return null
    return accountKey(name.slice(0, name.length - tail.length)) ?? null
  }
  // A search targets the account named by its sAMAccountName filter, or else by a base DN of the form CN=<sam>,CN=Users,<baseDn>.
  const targetOf = (base: string, filter: string): string => {
    const bySam = /\(sAMAccountName=([^)]*)\)/.exec(filter)?.[1]
    if (bySam !== undefined) return bySam
    const tail = `,cn=users,${baseDn}`.toLowerCase()
    const lower = base.toLowerCase()
    return lower.startsWith('cn=') && lower.endsWith(tail)
      ? base.slice(3, base.length - tail.length)
      : ''
  }

  const answerGroupSearch = (
    id: number,
    filter: string,
    send: (bytes: Uint8Array) => void,
  ) => {
    const sam = /\(sAMAccountName=([^)]*)\)/.exec(filter)?.[1] ?? ''
    if (options.groupLookup === 'error') return send(result(id, 0x65, 32))
    if (
      options.groupLookup === 'missing' ||
      sam.toLowerCase() !== editorGroupSam.toLowerCase()
    )
      return send(result(id, 0x65, 0))
    const dn = options.editorGroupDn ?? editorGroupDn
    if (options.groupLookup === 'duplicate') {
      send(entry(id, dn, []))
      send(entry(id, `CN=GP-ACO-ADMIN-COPY,OU=Groups,${baseDn}`, []))
      return send(result(id, 0x65, 4))
    }
    send(entry(id, dn, []))
    send(result(id, 0x65, 0))
  }

  directory.network = {
    async connect(address: string) {
      directory.connections.push(address)
      if (options.connectError)
        throw new Error('synthetic connect failure with secret-host-detail')
      let controller!: ReadableStreamDefaultController<Uint8Array>
      let bound: string | null = null
      const readable = new ReadableStream<Uint8Array>({
        start: (value) => {
          controller = value
        },
      })
      const send = (bytes: Uint8Array) => {
        const size = options.chunkSize ?? bytes.length
        for (let offset = 0; offset < bytes.length; offset += size)
          controller.enqueue(bytes.slice(offset, offset + size))
      }
      const writable = new WritableStream<Uint8Array>({
        write(bytes) {
          if (options.hang) return
          const outer = readElement(bytes)
          const [idElement, operation] = children(outer.content)
          const requestId = decodeInteger(idElement!.content)
          const id = options.wrongMessageId ? requestId + 7 : requestId
          if (operation!.tag === 0x42) {
            directory.unbinds++
            return
          }
          const fields = children(operation!.content)
          if (operation!.tag === 0x60) {
            const name = decoder.decode(fields[1]!.content)
            const password = decoder.decode(fields[2]!.content)
            directory.binds.push({ name, password })
            const resolved = resolveBind(name)
            const user = resolved === null ? undefined : options.users[resolved]
            const code =
              options.bindCode ??
              (user && password !== '' && user.password === password ? 0 : 49)
            if (code === 0) bound = resolved
            send(result(id, 0x61, code))
            return
          }
          if (operation!.tag === 0x77) {
            directory.whoAmIs++
            const mode = options.whoAmI ?? 'sam'
            if (mode === 'unsupported') {
              send(result(id, 0x78, 2))
              return
            }
            send(
              result(id, 0x78, 0, octetString(whoAmIText(mode, bound), 0x8b)),
            )
            return
          }
          if (operation!.tag !== 0x63) throw new Error('Unexpected request')
          const filter = describeFilter(fields[6]!)
          const searchBase = decoder.decode(fields[0]!.content)
          directory.searches.push({
            baseDn: searchBase,
            sizeLimit: decodeInteger(fields[3]!.content),
            scope: decodeInteger(fields[1]!.content),
            filter,
          })
          if (bound === null) {
            send(result(id, 0x65, 1))
            return
          }
          if (filter.includes('(objectClass=group)')) {
            answerGroupSearch(id, filter, send)
            return
          }
          const sam = targetOf(searchBase, filter)
          const key = accountKey(sam)
          const user = key === undefined ? undefined : options.users[key]
          const group =
            /\(memberOf:1\.2\.840\.113556\.1\.4\.1941:=([^)]*)\)/.exec(
              filter,
            )?.[1]
          const visible =
            user && !(user.disabled && filter.includes(BIT_AND_FILTER))
          if (group !== undefined) {
            // Membership answer: the account matches only when it is in the group, directly or nested.
            if (visible && memberships(user.groups).has(group.toLowerCase()))
              send(entry(id, `CN=${key},CN=Users,${baseDn}`, []))
            send(result(id, 0x65, 0))
            return
          }
          if (!visible) {
            send(result(id, 0x65, 0))
            return
          }
          // The sAMAccountName returned is the one AD stores, which may differ in case from the typed name.
          const attributes = [
            attribute('sAMAccountName', [encoder.encode(key!)]),
            ...(user.displayName === undefined
              ? []
              : [attribute('displayName', [encoder.encode(user.displayName)])]),
            ...(options.oversizeAttribute
              ? [
                  attribute('description', [
                    new Uint8Array(options.oversizeAttribute),
                  ]),
                ]
              : []),
          ]
          send(entry(id, `CN=${key},CN=Users,${baseDn}`, attributes))
          if (options.multipleMatches) {
            // AD stops at sizeLimit 2 and answers sizeLimitExceeded (4).
            send(entry(id, `CN=${key}2,CN=Users,${baseDn}`, attributes))
            send(result(id, 0x65, 4))
            return
          }
          send(result(id, 0x65, 0))
        },
      })
      return {
        readable,
        writable,
        close: async () => {
          directory.closed++
          try {
            controller.close()
          } catch {
            // Already closed.
          }
        },
      }
    },
  }
  return directory
}

export interface CountingLimiter {
  keys: string[]
  limit(options: { key: string }): Promise<{ success: boolean }>
}

/** A rate-limit binding double: allows `max` calls per key, then refuses. */
export function countingLimiter(max: number): CountingLimiter {
  const counts = new Map<string, number>()
  const limiter: CountingLimiter = {
    keys: [],
    async limit({ key }) {
      limiter.keys.push(key)
      const count = (counts.get(key) ?? 0) + 1
      counts.set(key, count)
      return { success: count <= max }
    },
  }
  return limiter
}

export const workerVars = {
  LDAP_HOST: '192.0.2.10',
  LDAP_PORT: '389',
  LDAP_UPN_SUFFIX: suffix,
  LDAP_BASE_DN: baseDn,
  LDAP_EDITOR_GROUP: editorGroupSam,
}

/** Worker environment: the LDAP vars, the directory double and rate-limit doubles (5 per user, 20 per IP). */
export function workerEnv(
  directory: FakeDirectory,
  overrides: Record<string, unknown> = {},
): CmsAdAuthConfig {
  return {
    ...workerVars,
    AD_NETWORK: directory.network,
    LOGIN_USER_LIMIT: countingLimiter(5),
    LOGIN_IP_LIMIT: countingLimiter(20),
    ...overrides,
  } as unknown as CmsAdAuthConfig
}

/** Lets pending promise continuations run (setImmediate is not faked). */
export const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
