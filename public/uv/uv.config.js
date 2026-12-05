/* Cove - Ultraviolet client config. Paths are absolute on purpose.
 *
 * The xor codec is inlined so the landing page does not have to download the
 * whole ultraviolet bundle just to encode a link. The service worker still
 * imports the bundle for UVServiceWorker.
 */
(function () {
  const xor = {
    encode(value) {
      if (!value) return value;
      let out = "";
      for (let i = 0; i < value.length; i++) {
        out += i % 2 ? String.fromCharCode(value.charCodeAt(i) ^ 2) : value[i];
      }
      return encodeURIComponent(out);
    },
    decode(value) {
      if (!value) return value;
      const [path, ...search] = value.split("?");
      const plain = decodeURIComponent(path);
      let out = "";
      for (let i = 0; i < plain.length; i++) {
        out += i % 2 ? String.fromCharCode(plain.charCodeAt(i) ^ 2) : plain[i];
      }
      return out + (search.length ? "?" + search.join("?") : "");
    },
  };

  self.__uv$config = {
    prefix: "/cove/",
    encodeUrl: xor.encode,
    decodeUrl: xor.decode,
    handler: "/uv/uv.handler.js?v=37",
    client: "/uv/uv.client.js?v=38",
    bundle: "/uv/uv.bundle.js?v=41",
    config: "/uv/uv.config.js?v=46",
    sw: "/uv/uv.sw.js?v=38",
    /*
     * Runs before the proxied page's own scripts. A modal alert freezes the
     * whole shell until someone taps OK, and on a tablet nobody is watching
     * the console. Errors still land in the console with their stack.
     */
    inject: [
      {
        host: ".*",
        injectTo: "head",
        html:
          "<script>window.alert=function(m){console.error('[cove] alert:',m&&m.stack?m.stack:String(m))};" +
          "window.onerror=function(m,s,l,c,e){console.error('[cove] error:',m,'@',s+':'+l+':'+c,e&&e.stack?e.stack:'');};</script>",
      },
    ],
  };
})();
