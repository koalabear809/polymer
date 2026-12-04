// Just enough of the browser for the vim layer to run under node --test.
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);
globalThis.cancelAnimationFrame ??= (id) => clearTimeout(id);
globalThis.window ??= globalThis;
globalThis.window.addEventListener ??= () => {};
