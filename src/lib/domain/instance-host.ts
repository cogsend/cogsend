function stripBrackets(hostname: string): string {
	return hostname.toLowerCase().replace(/^\[|\]$/g, '');
}

export function isPrivateIpv4(ip: string): boolean {
	const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
	if (!m) return false;
	const [a, b] = [Number(m[1]), Number(m[2])];
	if ([a, b, Number(m[3]), Number(m[4])].some((n) => n > 255)) return false;
	if (a === 10) return true;
	if (a === 127) return true;
	if (a === 0) return true;
	if (a === 192 && b === 168) return true;
	if (a === 169 && b === 254) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 100 && b >= 64 && b <= 127) return true;
	return false;
}

// Parse one IPv4 part, accepting decimal, octal (leading 0) and hex (0x).
// Browsers historically accept all three, so the SSRF check must too:
// `0177.0.0.1` and `0x7f.0.0.1` both mean 127.0.0.1.
function parseIpv4Part(part: string): number | null {
	if (/^0x[0-9a-f]+$/i.test(part)) return parseInt(part, 16);
	if (/^0[0-7]+$/.test(part)) return parseInt(part, 8);
	if (/^\d+$/.test(part)) return Number(part);
	return null;
}

function expandShortIpv4(host: string): string | null {
	// Single hex word (`0x7f000001`) is also a valid IPv4 literal.
	if (/^0x[0-9a-f]{1,8}$/i.test(host)) {
		const n = parseInt(host, 16);
		return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
	}
	if (!/^(?:0x[0-9a-f]+|0[0-7]*|\d+)(?:\.(?:0x[0-9a-f]+|0[0-7]*|\d+)){0,3}$/i.test(host))
		return null;
	const parsed = host.split('.').map(parseIpv4Part);
	if (parsed.some((n) => n === null || (n as number) < 0)) return null;
	const parts = parsed as number[];
	if (parts.length === 1) {
		const n = parts[0] as number;
		if (n > 0xffffffff) return null;
		return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
	}
	if (parts.length === 2) {
		if ((parts[0] as number) > 255 || (parts[1] as number) > 0xffffff) return null;
		const [a, b] = parts as [number, number];
		return [a, (b >>> 16) & 255, (b >>> 8) & 255, b & 255].join('.');
	}
	if (parts.length === 3) {
		const [a, b, c] = parts as [number, number, number];
		if (a > 255 || b > 255 || c > 0xffff) return null;
		return [a, b, (c >>> 8) & 255, c & 255].join('.');
	}
	if (parts.some((n) => n > 255)) return null;
	return parts.join('.');
}

/**
 * Ranges no public server sits in: documentation, benchmarking, multicast and
 * reserved space. Checked only for an address written as one, not inside a
 * hostname, where `239.1` is as likely to be a version number.
 */
function isReservedIpv4(ip: string): boolean {
	const [a, b, c] = ip.split('.').map(Number);
	if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
	if (a === 198 && (b === 18 || b === 19)) return true;
	if (a === 198 && b === 51 && c === 100) return true;
	if (a === 203 && b === 0 && c === 113) return true;
	return a >= 224;
}

function isBlockedIpv4Literal(ip: string): boolean {
	return isPrivateIpv4(ip) || isReservedIpv4(ip);
}

/** The eight 16-bit groups of an IPv6 address, or null when it is not one. */
function ipv6Groups(host: string): number[] | null {
	let rest = host;
	const tail: number[] = [];
	const dotted = rest.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
	if (dotted) {
		const bytes = dotted.slice(2).map(Number);
		if (bytes.some((n) => n > 255)) return null;
		tail.push((bytes[0] << 8) | bytes[1], (bytes[2] << 8) | bytes[3]);
		rest = dotted[1].endsWith('::') ? dotted[1] : dotted[1].slice(0, -1);
	}
	const halves = rest.split('::');
	if (halves.length > 2) return null;
	const words = (part: string) =>
		part === ''
			? []
			: part.split(':').map((w) => (/^[0-9a-f]{1,4}$/i.test(w) ? parseInt(w, 16) : NaN));
	const head = words(halves[0]);
	const back = halves.length === 2 ? words(halves[1]) : [];
	if ([...head, ...back].some(Number.isNaN)) return null;
	const given = head.length + back.length + tail.length;
	if (halves.length === 1) return given === 8 ? [...head, ...tail] : null;
	if (given > 7) return null;
	return [...head, ...new Array<number>(8 - given).fill(0), ...back, ...tail];
}

function ipv4From(high: number, low: number): string {
	return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

/**
 * Loopback, link- and site-local, unique-local and multicast space, plus every
 * form that carries an IPv4 address inside (mapped, translated, compatible,
 * NAT64, 6to4, Teredo), judged by that address.
 */
function isBlockedIpv6(g: number[]): boolean {
	const [a, b, c, d, e, f, x, y] = g;
	if (a === 0 && b === 0 && c === 0 && d === 0) {
		const carriesIpv4 = (e === 0 && f === 0xffff) || (e === 0xffff && f === 0);
		return carriesIpv4 ? isBlockedIpv4Literal(ipv4From(x, y)) : true;
	}
	if (a === 0x64 && b === 0xff9b) {
		return c || d || e || f ? true : isBlockedIpv4Literal(ipv4From(x, y));
	}
	if (a === 0x2002) return isBlockedIpv4Literal(ipv4From(b, c));
	if (a === 0x2001 && b === 0) return isBlockedIpv4Literal(ipv4From(x ^ 0xffff, y ^ 0xffff));
	if (a === 0x2001 && b === 0xdb8) return true;
	if (a === 0x100 && b === 0 && c === 0 && d === 0) return true;
	if ((a & 0xffc0) === 0xfe80 || (a & 0xffc0) === 0xfec0) return true;
	if ((a & 0xfe00) === 0xfc00) return true;
	return (a & 0xff00) === 0xff00;
}

// Hostnames that always resolve to cloud metadata or internal infra.
// Checked in BOTH modes: even dev allowLocal must not reach instance metadata.
function isBlockedHostname(host: string): boolean {
	// Normalize: lowercase, strip trailing dots (`metadata.google.internal.`).
	const h = host.toLowerCase().replace(/\.+$/, '');
	if (h === 'metadata.google.internal' || h === 'metadata.google.internal.') return true;
	if (h === 'instance-data.compute.internal') return true;
	if (h === 'metadata.goog' || h === 'metadata.aws' || h === 'instance-data') return true;
	if (h === 'kubernetes.default' || h.endsWith('.kubernetes.default')) return true;
	if (h === 'kubernetes.default.svc' || h.includes('.svc.cluster.local')) return true;
	if (h.endsWith('.internal') || h.endsWith('.cluster.local')) return true;
	if (h.endsWith('.localdomain') || h.endsWith('.lan') || h.endsWith('.home')) return true;
	// Wildcard-DNS helpers resolve any subdomain to an attacker-chosen IP or
	// loopback and defeat string checks via DNS rebinding; no legitimate instance lives here.
	const wildcardSuffixes = [
		'nip.io',
		'sslip.io',
		'xip.io',
		'localtest.me',
		'lvh.me',
		'vcap.me',
		'traefik.me'
	];
	if (wildcardSuffixes.some((d) => h === d || h.endsWith(`.${d}`))) return true;
	return false;
}

function hostnameEmbedsPrivateIpv4(host: string): boolean {
	const re = /(\d{1,3}(?:\.\d{1,3}){1,3})/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(host)) !== null) {
		const expanded = expandShortIpv4(m[1]);
		if (expanded && isPrivateIpv4(expanded)) return true;
	}
	return false;
}

export function isBlockedInstanceHost(
	hostname: string,
	opts: { allowLocal?: boolean } = {}
): boolean {
	const host = stripBrackets(hostname).replace(/\.+$/, '');

	// Cloud metadata / internal DNS: blocked in every mode.
	if (isBlockedHostname(host)) return true;

	if (opts.allowLocal) {
		return host === '169.254.169.254' || host === 'metadata.google.internal';
	}

	if (
		host === 'localhost' ||
		host === '127.0.0.1' ||
		host === '0.0.0.0' ||
		host === '::1' ||
		host === '0000:0000:0000:0000:0000:0000:0000:0001' ||
		host.endsWith('.localhost') ||
		host.endsWith('.local')
	) {
		return true;
	}

	// A hostname never holds a colon, so this is an IPv6 address or nothing to fetch.
	if (host.includes(':')) {
		const groups = ipv6Groups(host);
		return groups ? isBlockedIpv6(groups) : true;
	}

	const expanded = expandShortIpv4(host);
	if (expanded && isBlockedIpv4Literal(expanded)) return true;

	if (hostnameEmbedsPrivateIpv4(host)) return true;

	return false;
}
