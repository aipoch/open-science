import ipaddr from 'ipaddr.js'

export function isDisallowedIpAddress(ipStr: string): boolean {
  if (!ipaddr.isValid(ipStr)) return true
  const parsed = ipaddr.parse(ipStr)
  if (parsed.kind() === 'ipv6') {
    const ipv6 = parsed as ipaddr.IPv6
    if (ipv6.isIPv4MappedAddress()) {
      const ipv4 = ipv6.toIPv4Address()
      return ipv4.range() !== 'unicast' || /^198\.(18|19)\./.test(ipv4.toString())
    }
    return parsed.range() !== 'unicast' || (ipv6.parts[0] & 0xe000) !== 0x2000
  }
  return parsed.range() !== 'unicast' || /^198\.(18|19)\./.test(ipStr)
}

export function isDisallowedHostname(rawHostname: string): boolean {
  const hostname = rawHostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
  if (!hostname) return true
  if (ipaddr.isValid(hostname)) {
    return isDisallowedIpAddress(hostname)
  }
  if (!hostname.includes('.')) return true
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    return true
  }
  return false
}

export function parseSafeExternalHttpsUrl(input: string): URL | null {
  try {
    const url = new URL(input)
    if (
      url.protocol !== 'https:' ||
      url.port ||
      url.username ||
      url.password ||
      isDisallowedHostname(url.hostname)
    ) {
      return null
    }
    return url
  } catch {
    return null
  }
}
