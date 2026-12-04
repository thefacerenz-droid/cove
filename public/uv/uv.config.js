/* Cove - Ultraviolet client config. Paths are absolute on purpose. */
self.__uv$config = {
  prefix: "/service/",
  encodeUrl: Ultraviolet.codec.xor.encode,
  decodeUrl: Ultraviolet.codec.xor.decode,
  handler: "/uv/uv.handler.js?v=24",
  client: "/uv/uv.client.js?v=24",
  bundle: "/uv/uv.bundle.js?v=24",
  config: "/uv/uv.config.js?v=24",
  sw: "/uv/uv.sw.js?v=24",
};
