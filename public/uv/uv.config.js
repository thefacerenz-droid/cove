/* Cove - Ultraviolet client config. Paths are absolute on purpose.
 *
 * The codec is inlined so the landing page does not have to download the
 * whole ultraviolet bundle just to encode a link. The service worker still
 * imports the bundle for UVServiceWorker.
 */
(function () {
  /*
   * Readable codec. The stock xor codec turns every proxied path into an
   * opaque string, and any site that locates its own tags with an attribute
   * selector ("script[src*=player]") stops matching once src is rewritten.
   * encodeURIComponent keeps the target legible inside the path, so those
   * selectors keep finding what they are looking for.
   */
  const codec = {
    encode(value) {
      return value ? encodeURIComponent(value) : value;
    },
    decode(value) {
      if (!value) return value;
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    },
  };

  self.__uv$config = {
    prefix: "/cove/",
    encodeUrl: codec.encode,
    decodeUrl: codec.decode,
    handler: "/uv/uv.handler.js?v=37",
    client: "/uv/uv.client.js?v=39",
    bundle: "/uv/uv.bundle.js?v=42",
    config: "/uv/uv.config.js?v=52",
    sw: "/uv/uv.sw.js?v=39",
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
      {
        /*
         * azgames gates the game behind a preroll ad. The ad SDK mounts a
         * full-screen "Preparing game" spinner and only calls loadGame() once
         * the ad reports back; when the ad script is slow or blocked that
         * callback never fires and the spinner sits there forever. The page
         * hands its config to preroll.js through a plain global assignment,
         * so an accessor on that global can flip the gate off before the
         * manager reads it. The manager then takes its own "disabled"
         * fallback, which loads the game immediately.
         */
        host: "^azgames\\.io$|^game\\.azgame\\.io$",
        injectTo: "head",
        html:
          "<script>(function(){var held=null;" +
          "try{Object.defineProperty(window,'PrerollConfig',{configurable:true," +
          "get:function(){return held}," +
          "set:function(v){try{if(v&&typeof v==='object'){v.enabled=false;v.type='none'}}catch(e){}held=v}})}catch(e){}" +
          "})();<" + "/script>",
      },
    ],
  };
})();
