// SPDX-License-Identifier: AGPL-3.0-only
// The single-file Emscripten build defines its own memory. A wrapper around
// JS grow() would leave native memory.grow unrestricted.
export function capNgspiceMemory(binary: Uint8Array) {
  let offset = 8;
  function u32() {
    let value = 0;
    for (let shift = 0; shift <= 28 && offset < binary.length; shift += 7) {
      const b = binary[offset++];
      value += (b & 127) * 2 ** shift;
      if (b < 128) return value;
    }
    throw Error('ngspice WASM 段长度无效');
  }
  while (offset < binary.length) {
    const section = binary[offset++];
    const length = u32();
    if (section === 5) {
      // One wasm32 memory, 4096 initial pages and 32768 max. Keep the
      // original LEB width while reducing the maximum to 8192 pages.
      if (length !== 7 || u32() !== 1 || u32() !== 1 || u32() !== 4096 || u32() !== 32768) break;
      binary.set([0x80, 0xc0, 0], offset - 3);
      return;
    }
    offset += length;
  }
  throw Error('ngspice WASM 内存布局变化，须重新验证限制');
}

let compiled: Promise<WebAssembly.Module> | undefined;
export function limitedNgspice(factory: typeof import('@o.z/ngspice-wasm').default) {
  if (!compiled) {
    // This package exports no separate .wasm asset. Extract only the data.
    const encoded = /AGFzbQE[A-Za-z0-9+/=]+/.exec(Function.prototype.toString.call(factory))?.[0];
    if (!encoded) throw Error('ngspice WASM 内嵌资源不可用');
    const raw = atob(encoded);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < bytes.length; i++) bytes[i] = raw.charCodeAt(i);
    capNgspiceMemory(bytes);
    compiled = WebAssembly.compile(bytes);
  }
  return compiled;
}
