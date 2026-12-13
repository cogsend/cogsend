/**
 * Read a request or response body up to `maxBytes`, or null once it passes
 * that. `arrayBuffer()` and `json()` buffer the whole body before any size
 * check can run, and a body without a Content-Length can be as large as the
 * platform lets a request be, which runs the isolate out of memory (1102)
 * instead of answering with a clean refusal.
 */
export async function readCapped(
	source: Request | Response,
	maxBytes: number
): Promise<Uint8Array | null> {
	const declared = Number(source.headers.get('content-length') ?? '');
	if (Number.isFinite(declared) && declared > maxBytes) return null;
	if (!source.body) return new Uint8Array(await source.arrayBuffer());
	const reader = source.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) return null;
			chunks.push(value);
		}
	} finally {
		// Stop a sender that keeps pushing bytes after we have given up.
		await reader.cancel().catch(() => {});
	}
	const bytes = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, at);
		at += chunk.byteLength;
	}
	return bytes;
}
