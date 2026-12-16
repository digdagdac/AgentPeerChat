import crc32Wasm from './crc32.wasm';
import { registerCrc32Wasm } from './image-format';

// Wrangler entry point. Wrangler bundles the static .wasm import as a WebAssembly.Module
// (runtime compilation is not allowed on Workers). Tests and the Node server bundle
// src/cloudflare.ts or src/index.ts directly and keep the JS CRC32 fallback.
registerCrc32Wasm(crc32Wasm);

export { default, MailboxHub } from './cloudflare';