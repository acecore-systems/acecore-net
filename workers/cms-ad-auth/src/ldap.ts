// Ported from acecore-crm src/server/ldap.ts (origin/main 5e826fc470bcc64b97105214d227a331ebd7487e).
// Removed from the CRM version: role groups, objectGUID and ldapIssuer. This module only answers
// whether a typed AD account is a member of LDAP_EDITOR_GROUP.
//
// Minimal LDAPv3 client for Samba AD DC: simple bind, WhoAmI, search and unbind over a plaintext
// TCP socket. Workers VPC network bindings (beta) only support plaintext connect(); the Cloudflare
// Mesh segment carries the encryption. BER is implemented here on purpose: no external library,
// bounded input only.

export const LDAP_TIMEOUT_MS = 10_000
export const LDAP_MAX_RECEIVE_BYTES = 64 * 1024
/** sAMAccountName shape. Used for typed usernames and for the editor group name. */
export const usernamePattern = /^[A-Za-z0-9._-]{1,64}$/
export const MAX_PASSWORD_LENGTH = 256

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8')
const IN_CHAIN = '1.2.840.113556.1.4.1941'
const BIT_AND = '1.2.840.113556.1.4.803'
const WHOAMI_OID = '1.3.6.1.4.1.4203.1.11.3'
const SCOPE_BASE = 0
const SCOPE_SUBTREE = 2
const SUCCESS = 0
const INVALID_CREDENTIALS = 49
const SIZE_LIMIT_EXCEEDED = 4

/** Connection or protocol failure. Never carries server output. */
export class LdapError extends Error {
  constructor(message = 'LDAP service unavailable') {
    super(message)
    this.name = 'LdapError'
  }
}

export interface LdapConfig {
  host: string
  port: number
  upnSuffix: string
  baseDn: string
  editorGroup: string
}

export interface LdapSocket {
  readable: ReadableStream<Uint8Array>
  writable: WritableStream<Uint8Array>
  close(): Promise<void> | void
}

/** The Workers VPC network binding shape: only connect() is used. */
export interface LdapNetwork {
  connect(address: string): LdapSocket | Promise<LdapSocket>
}

export type LdapAuthResult =
  | { status: 'ok'; username: string; displayName: string }
  | { status: 'invalid' }
  | { status: 'forbidden' }

/** A search result entry: its DN and its attributes keyed by lower-case name. */
export interface LdapEntry {
  dn: string
  attributes: Map<string, Uint8Array[]>
}

type ConfigSource = {
  LDAP_HOST?: string
  LDAP_PORT?: string
  LDAP_UPN_SUFFIX?: string
  LDAP_BASE_DN?: string
  LDAP_EDITOR_GROUP?: string
}

function validDn(value: string | undefined): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 3 &&
    value.length <= 512 &&
    value.includes('=') &&
    !/[\u0000-\u001f\u007f]/u.test(value)
  )
}

/** Returns null (login stays closed) when any value is missing or malformed. */
export function ldapConfigFrom(env: ConfigSource): LdapConfig | null {
  const host = env.LDAP_HOST ?? ''
  const suffix = env.LDAP_UPN_SUFFIX ?? ''
  const portText = (env.LDAP_PORT ?? '').trim() || '389'
  const baseDn = env.LDAP_BASE_DN
  const editorGroup = env.LDAP_EDITOR_GROUP ?? ''
  if (!/^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(host)) return null
  if (!/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(suffix) || suffix.length > 253)
    return null
  if (!/^[0-9]{1,5}$/.test(portText)) return null
  const port = Number(portText)
  if (port < 1 || port > 65535) return null
  if (!validDn(baseDn)) return null
  if (!usernamePattern.test(editorGroup)) return null
  return { host, port, upnSuffix: suffix, baseDn, editorGroup }
}

// ---- BER encoding -------------------------------------------------------------

function concat(parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(
    parts.reduce((sum, part) => sum + part.length, 0),
  )
  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.length
  }
  return result
}

function lengthBytes(length: number): Uint8Array {
  if (length < 0x80) return Uint8Array.of(length)
  if (length <= 0xff) return Uint8Array.of(0x81, length)
  if (length <= 0xffff) return Uint8Array.of(0x82, length >> 8, length & 0xff)
  if (length <= 0xffffff)
    return Uint8Array.of(
      0x83,
      length >> 16,
      (length >> 8) & 0xff,
      length & 0xff,
    )
  throw new LdapError('BER value too long')
}

export function tlv(tag: number, ...content: Uint8Array[]): Uint8Array {
  const body = concat(content)
  return concat([Uint8Array.of(tag), lengthBytes(body.length), body])
}

export function octetString(
  value: string | Uint8Array,
  tag = 0x04,
): Uint8Array {
  return tlv(tag, typeof value === 'string' ? encoder.encode(value) : value)
}

export function integer(value: number, tag = 0x02): Uint8Array {
  if (!Number.isSafeInteger(value) || value < -0x80000000 || value > 0x7fffffff)
    throw new LdapError('Integer out of range')
  const bytes: number[] = []
  let rest = value
  while (true) {
    bytes.unshift(rest & 0xff)
    rest >>= 8
    const sign = bytes[0]! & 0x80
    if ((rest === 0 && !sign) || (rest === -1 && sign)) break
  }
  return tlv(tag, Uint8Array.from(bytes))
}

const enumerated = (value: number) => integer(value, 0x0a)
const boolean = (value: boolean) =>
  tlv(0x01, Uint8Array.of(value ? 0xff : 0x00))

// ---- RFC 4515 filters ---------------------------------------------------------

/** Escape an untrusted assertion value for use inside a string filter. */
export function escapeFilterValue(value: string): string {
  return value.replace(
    /[\\*()\u0000]/g,
    (character) => `\\${character.charCodeAt(0).toString(16).padStart(2, '0')}`,
  )
}

function decodeFilterValue(text: string): Uint8Array {
  const bytes: number[] = []
  for (let index = 0; index < text.length;) {
    const character = text[index]!
    if (character === '\\') {
      const hex = text.slice(index + 1, index + 3)
      if (!/^[0-9A-Fa-f]{2}$/.test(hex))
        throw new LdapError('Invalid filter escape')
      bytes.push(parseInt(hex, 16))
      index += 3
    } else if (character === '*' || character === '(' || character === ')') {
      throw new LdapError('Unescaped filter character')
    } else {
      const point = text.codePointAt(index)!
      const char = String.fromCodePoint(point)
      bytes.push(...encoder.encode(char))
      index += char.length
    }
  }
  return Uint8Array.from(bytes)
}

function parseItem(item: string): Uint8Array {
  const extensible = item.indexOf(':=')
  if (extensible >= 0) {
    const [attribute = '', ...options] = item.slice(0, extensible).split(':')
    let rule = ''
    let dnAttributes = false
    for (const option of options) {
      if (option.toLowerCase() === 'dn') dnAttributes = true
      else if (!rule && /^[0-9]+(\.[0-9]+)*$/.test(option)) rule = option
      else throw new LdapError('Invalid extensible match')
    }
    if (
      (attribute && !/^[A-Za-z0-9.-]+$/.test(attribute)) ||
      (!attribute && !rule)
    )
      throw new LdapError('Invalid extensible match')
    return tlv(
      0xa9,
      ...(rule ? [octetString(rule, 0x81)] : []),
      ...(attribute ? [octetString(attribute, 0x82)] : []),
      octetString(decodeFilterValue(item.slice(extensible + 2)), 0x83),
      ...(dnAttributes ? [tlv(0x84, Uint8Array.of(0xff))] : []),
    )
  }
  const equals = item.indexOf('=')
  const attribute = equals > 0 ? item.slice(0, equals) : ''
  if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(attribute))
    throw new LdapError('Unsupported filter item')
  return tlv(
    0xa3,
    octetString(attribute),
    octetString(decodeFilterValue(item.slice(equals + 1))),
  )
}

/** Supports &, ! and equality / extensible-match items; no substring, presence or ordering. */
export function encodeFilter(filter: string): Uint8Array {
  let position = 0
  function parse(depth: number): Uint8Array {
    if (depth > 8 || filter[position] !== '(')
      throw new LdapError('Invalid filter')
    position++
    const operator = filter[position]
    if (operator === '&' || operator === '|') {
      position++
      const children: Uint8Array[] = []
      while (filter[position] === '(') children.push(parse(depth + 1))
      if (!children.length || filter[position++] !== ')')
        throw new LdapError('Invalid filter')
      return tlv(operator === '&' ? 0xa0 : 0xa1, ...children)
    }
    if (operator === '!') {
      position++
      const child = parse(depth + 1)
      if (filter[position++] !== ')') throw new LdapError('Invalid filter')
      return tlv(0xa2, child)
    }
    const end = filter.indexOf(')', position)
    if (end < 0) throw new LdapError('Invalid filter')
    const item = parseItem(filter.slice(position, end))
    position = end + 1
    return item
  }
  const encoded = parse(0)
  if (position !== filter.length) throw new LdapError('Invalid filter')
  return encoded
}

// ---- Requests -----------------------------------------------------------------

const message = (id: number, operation: Uint8Array) =>
  tlv(0x30, integer(id), operation)

export function bindRequest(
  id: number,
  name: string,
  password: string,
): Uint8Array {
  return message(
    id,
    tlv(0x60, integer(3), octetString(name), octetString(password, 0x80)),
  )
}

export function searchRequest(
  id: number,
  baseDn: string,
  filter: string,
  attributes: string[],
  sizeLimit: number,
  scope = SCOPE_SUBTREE,
): Uint8Array {
  return message(
    id,
    tlv(
      0x63,
      octetString(baseDn),
      enumerated(scope),
      enumerated(0),
      integer(sizeLimit),
      integer(10),
      boolean(false),
      encodeFilter(filter),
      tlv(0x30, ...attributes.map((attribute) => octetString(attribute))),
    ),
  )
}

export function unbindRequest(id: number): Uint8Array {
  return message(id, Uint8Array.of(0x42, 0x00))
}

/** RFC 4532 WhoAmI: an ExtendedRequest whose requestName is the WhoAmI OID, with no requestValue. */
export function whoAmIRequest(id: number): Uint8Array {
  return message(id, tlv(0x77, octetString(WHOAMI_OID, 0x80)))
}

// ---- BER decoding -------------------------------------------------------------

interface BerElement {
  tag: number
  content: Uint8Array
  next: number
}

export function readElement(bytes: Uint8Array, offset = 0): BerElement {
  const tag = bytes[offset]
  const first = bytes[offset + 1]
  if (tag === undefined || first === undefined || (tag & 0x1f) === 0x1f)
    throw new LdapError('Malformed BER')
  let length = first
  let start = offset + 2
  if (first >= 0x80) {
    const count = first & 0x7f
    if (count < 1 || count > 3) throw new LdapError('Unsupported BER length')
    length = 0
    for (let index = 0; index < count; index++) {
      const byte = bytes[start + index]
      if (byte === undefined) throw new LdapError('Malformed BER')
      length = length * 256 + byte
    }
    start += count
  }
  if (start + length > bytes.length) throw new LdapError('Truncated BER')
  return {
    tag,
    content: bytes.subarray(start, start + length),
    next: start + length,
  }
}

function children(content: Uint8Array): BerElement[] {
  const result: BerElement[] = []
  for (let offset = 0; offset < content.length;) {
    const element = readElement(content, offset)
    result.push(element)
    offset = element.next
  }
  return result
}

export function decodeInteger(content: Uint8Array): number {
  if (content.length < 1 || content.length > 4)
    throw new LdapError('Invalid INTEGER')
  let value = content[0]! & 0x80 ? -1 : 0
  for (const byte of content) value = value * 256 + byte
  return value
}

export type LdapResponse =
  | { type: 'bind' | 'done'; resultCode: number }
  | { type: 'entry'; dn: string; attributes: Map<string, Uint8Array[]> }
  | { type: 'reference' }
  | { type: 'extended'; resultCode: number; value: Uint8Array | null }

function resultCodeOf(content: Uint8Array): number {
  const parts = children(content)
  if (parts.length < 3 || parts[0]!.tag !== 0x0a)
    throw new LdapError('Invalid LDAPResult')
  return decodeInteger(parts[0]!.content)
}

/** ExtendedResponse: LDAPResult, then an optional responseValue [11] carrying raw bytes. */
function extendedOf(content: Uint8Array): LdapResponse {
  const responseValue = children(content).find((part) => part.tag === 0x8b)
  return {
    type: 'extended',
    resultCode: resultCodeOf(content),
    value: responseValue ? responseValue.content : null,
  }
}

export function parseMessage(bytes: Uint8Array): {
  id: number
  response: LdapResponse
} {
  const outer = readElement(bytes)
  if (outer.tag !== 0x30 || outer.next !== bytes.length)
    throw new LdapError('Invalid LDAPMessage')
  const [id, operation] = children(outer.content)
  if (!id || id.tag !== 0x02 || !operation)
    throw new LdapError('Invalid LDAPMessage')
  const messageId = decodeInteger(id.content)
  if (operation.tag === 0x61)
    return {
      id: messageId,
      response: { type: 'bind', resultCode: resultCodeOf(operation.content) },
    }
  if (operation.tag === 0x65)
    return {
      id: messageId,
      response: { type: 'done', resultCode: resultCodeOf(operation.content) },
    }
  if (operation.tag === 0x73)
    return { id: messageId, response: { type: 'reference' } }
  if (operation.tag === 0x78)
    return { id: messageId, response: extendedOf(operation.content) }
  if (operation.tag !== 0x64) throw new LdapError('Unexpected LDAP operation')
  // SearchResultEntry: objectName (LDAPDN, an OCTET STRING) followed by the attribute list.
  const [objectName, list] = children(operation.content)
  if (!objectName || objectName.tag !== 0x04 || !list || list.tag !== 0x30)
    throw new LdapError('Invalid SearchResultEntry')
  const attributes = new Map<string, Uint8Array[]>()
  for (const attribute of children(list.content)) {
    const [type, values] = children(attribute.content)
    if (
      attribute.tag !== 0x30 ||
      !type ||
      type.tag !== 0x04 ||
      !values ||
      values.tag !== 0x31
    )
      throw new LdapError('Invalid attribute')
    attributes.set(
      decoder.decode(type.content).toLowerCase(),
      children(values.content).map((value) => value.content),
    )
  }
  return {
    id: messageId,
    response: {
      type: 'entry',
      dn: decoder.decode(objectName.content),
      attributes,
    },
  }
}

/** Total byte length of the first complete LDAPMessage in the buffer, or null when more input is needed. */
function frameLength(buffer: Uint8Array): number | null {
  if (buffer.length < 2) return null
  if (buffer[0] !== 0x30) throw new LdapError('Unexpected data')
  const first = buffer[1]!
  if (first < 0x80) return 2 + first
  const count = first & 0x7f
  if (count < 1 || count > 3) throw new LdapError('Unsupported BER length')
  if (buffer.length < 2 + count) return null
  let length = 0
  for (let index = 0; index < count; index++)
    length = length * 256 + buffer[2 + index]!
  return 2 + count + length
}

/**
 * Interprets the WhoAmI authorization identity: "u:DOMAIN\sam", "u:sam" or "dn:...".
 * The DOMAIN part is dropped; only the sAMAccountName or the DN is used for the lookup.
 */
export function parseAuthzId(
  value: Uint8Array | null,
):
  | { kind: 'sam'; sam: string }
  | { kind: 'dn'; dn: string }
  | { kind: 'anonymous' } {
  if (!value || value.length === 0) return { kind: 'anonymous' }
  const text = decoder.decode(value)
  if (text.startsWith('u:')) {
    const name = text.slice(2)
    const sam = name.slice(name.lastIndexOf('\\') + 1)
    if (!sam) throw new LdapError('Invalid authzId')
    return { kind: 'sam', sam }
  }
  if (text.startsWith('dn:')) {
    const dn = text.slice(3)
    if (!dn) throw new LdapError('Invalid authzId')
    return { kind: 'dn', dn }
  }
  throw new LdapError('Unsupported authzId')
}

// ---- Connection ---------------------------------------------------------------

class LdapClient {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>
  private readonly deadline: Promise<never>
  private buffer: Uint8Array = new Uint8Array(0)
  private received = 0
  private nextId = 1

  constructor(socket: LdapSocket, deadline: Promise<never>) {
    this.reader = socket.readable.getReader()
    this.writer = socket.writable.getWriter()
    this.deadline = deadline
  }

  private within<T>(operation: Promise<T>): Promise<T> {
    return Promise.race([operation, this.deadline])
  }

  private async read(): Promise<Uint8Array> {
    while (true) {
      const length = frameLength(this.buffer)
      if (length !== null) {
        if (length > LDAP_MAX_RECEIVE_BYTES)
          throw new LdapError('Response too large')
        if (this.buffer.length >= length) {
          const frame = this.buffer.slice(0, length)
          this.buffer = this.buffer.slice(length)
          return frame
        }
      }
      const chunk = await this.within(this.reader.read())
      if (chunk.done) throw new LdapError('Connection closed')
      this.received += chunk.value.length
      if (this.received > LDAP_MAX_RECEIVE_BYTES)
        throw new LdapError('Response exceeds limit')
      this.buffer = concat([this.buffer, chunk.value])
    }
  }

  async bind(name: string, password: string): Promise<number> {
    const id = this.nextId++
    await this.within(this.writer.write(bindRequest(id, name, password)))
    const reply = parseMessage(await this.read())
    if (reply.id !== id || reply.response.type !== 'bind')
      throw new LdapError('Unexpected bind response')
    return reply.response.resultCode
  }

  async search(
    baseDn: string,
    filter: string,
    attributes: string[],
    sizeLimit: number,
    scope = SCOPE_SUBTREE,
  ): Promise<{ resultCode: number; entries: LdapEntry[] }> {
    const id = this.nextId++
    await this.within(
      this.writer.write(
        searchRequest(id, baseDn, filter, attributes, sizeLimit, scope),
      ),
    )
    const entries: LdapEntry[] = []
    while (true) {
      const reply = parseMessage(await this.read())
      if (reply.id !== id) throw new LdapError('Unexpected message ID')
      if (reply.response.type === 'entry')
        entries.push({
          dn: reply.response.dn,
          attributes: reply.response.attributes,
        })
      else if (reply.response.type === 'done')
        return { resultCode: reply.response.resultCode, entries }
      else if (reply.response.type !== 'reference')
        throw new LdapError('Unexpected search response')
    }
  }

  async whoAmI(): Promise<{ resultCode: number; value: Uint8Array | null }> {
    const id = this.nextId++
    await this.within(this.writer.write(whoAmIRequest(id)))
    const reply = parseMessage(await this.read())
    if (reply.id !== id || reply.response.type !== 'extended')
      throw new LdapError('Unexpected WhoAmI response')
    return {
      resultCode: reply.response.resultCode,
      value: reply.response.value,
    }
  }

  async unbind(): Promise<void> {
    try {
      await this.within(this.writer.write(unbindRequest(this.nextId++)))
    } catch {
      // Best effort before closing.
    }
  }
}

/** Closes a socket without letting a close failure reach the caller. */
async function closeQuietly(socket: LdapSocket): Promise<void> {
  try {
    await socket.close()
  } catch {
    // The request has already finished; there is nothing to report.
  }
}

/**
 * Binds as the typed user (UPN), takes the authenticated identity from WhoAmI, reads that account
 * and checks that its sAMAccountName is the typed one. Then it checks membership of the editor
 * group, nested groups included. Malformed input is rejected before any network call, so an empty
 * password can never become an unauthenticated bind.
 */
export async function ldapAuthenticate(
  network: LdapNetwork,
  config: LdapConfig,
  username: string,
  password: string,
): Promise<LdapAuthResult> {
  if (
    !usernamePattern.test(username) ||
    password.length < 1 ||
    password.length > MAX_PASSWORD_LENGTH
  )
    return { status: 'invalid' }
  let timer: ReturnType<typeof setTimeout> | undefined
  let expired = false
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true
      reject(new LdapError('LDAP timeout'))
    }, LDAP_TIMEOUT_MS)
  })
  deadline.catch(() => undefined)
  let socket: LdapSocket | undefined
  try {
    const opening = new Promise<LdapSocket>((resolve) =>
      resolve(network.connect(`${config.host}:${config.port}`)),
    )
    // A socket that arrives after the deadline has already failed the request is closed here.
    opening.then(
      (late) => {
        if (expired) void closeQuietly(late)
      },
      () => undefined,
    )
    try {
      socket = await Promise.race([opening, deadline])
    } catch (error) {
      throw error instanceof LdapError
        ? error
        : new LdapError('LDAP connect failed')
    }
    const client = new LdapClient(socket, deadline)
    const bound = await client.bind(`${username}@${config.upnSuffix}`, password)
    if (bound === INVALID_CREDENTIALS) return { status: 'invalid' }
    // Anything else (for example strongerAuthRequired) is a server or configuration problem.
    if (bound !== SUCCESS) throw new LdapError('Bind rejected')
    // The bind name may resolve to another account than the one typed (an explicit UPN wins),
    // so the account to read is the one the bind authenticated as, as reported by WhoAmI.
    const who = await client.whoAmI()
    if (who.resultCode !== SUCCESS) throw new LdapError('WhoAmI failed')
    const principal = parseAuthzId(who.value)
    if (principal.kind === 'anonymous') return { status: 'invalid' }
    // A DN from WhoAmI is used only when it lies under the configured base; the search then reads that one entry.
    const target =
      principal.kind === 'sam'
        ? {
            base: config.baseDn,
            scope: SCOPE_SUBTREE,
            account: `(objectCategory=person)(objectClass=user)(sAMAccountName=${escapeFilterValue(principal.sam)})`,
          }
        : principal.dn.toLowerCase().endsWith(`,${config.baseDn.toLowerCase()}`)
          ? {
              base: principal.dn,
              scope: SCOPE_BASE,
              account: '(objectCategory=person)(objectClass=user)',
            }
          : null
    if (!target) return { status: 'invalid' }
    // Disabled accounts (ACCOUNTDISABLE) do not match, so they come back with no entry.
    const found = await client.search(
      target.base,
      `(&${target.account}(!(userAccountControl:${BIT_AND}:=2)))`,
      ['sAMAccountName', 'displayName'],
      2,
      target.scope,
    )
    if (
      found.resultCode === SIZE_LIMIT_EXCEEDED ||
      (found.resultCode === SUCCESS && found.entries.length !== 1)
    )
      return { status: 'invalid' }
    if (found.resultCode !== SUCCESS) throw new LdapError('Search failed')
    const account = found.entries[0]!
    // The account found must be the one typed: its sAMAccountName has to match the username, ignoring case.
    const samAccountName = decoder.decode(
      account.attributes.get('samaccountname')?.[0] ?? new Uint8Array(0),
    )
    if (
      !samAccountName ||
      samAccountName.toLowerCase() !== username.toLowerCase()
    )
      return { status: 'invalid' }
    const displayName = decoder
      .decode(account.attributes.get('displayname')?.[0] ?? new Uint8Array(0))
      .trim()
    // The editor group must resolve to exactly one group entry; anything else is a configuration problem.
    const group = await client.search(
      config.baseDn,
      `(&(objectClass=group)(sAMAccountName=${escapeFilterValue(config.editorGroup)}))`,
      ['1.1'],
      2,
    )
    if (group.resultCode !== SUCCESS || group.entries.length !== 1)
      throw new LdapError('Editor group lookup failed')
    const groupDn = group.entries[0]!.dn
    // In-chain matching: a direct or nested membership of the group both count.
    const membership = await client.search(
      target.base,
      `(&${target.account}(memberOf:${IN_CHAIN}:=${escapeFilterValue(groupDn)}))`,
      ['1.1'],
      2,
      target.scope,
    )
    if (membership.resultCode !== SUCCESS || membership.entries.length > 1)
      throw new LdapError('Group membership search failed')
    await client.unbind()
    if (membership.entries.length !== 1) return { status: 'forbidden' }
    return {
      status: 'ok',
      username: samAccountName,
      displayName: displayName || samAccountName,
    }
  } catch (error) {
    throw error instanceof LdapError
      ? error
      : new LdapError('LDAP request failed')
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (socket) void closeQuietly(socket)
  }
}
