/**
 * src/Utils/html-multiplayer.ts
 *
 * Preámbulo multijugador para mini-apps HTML: un `<script>` que expone
 * `window.room` con un cliente WebSocket (reconexión con backoff, cola de
 * mensajes, pausa al ocultar la página).
 *
 * Portado a TypeScript desde el archivo JavaScript ESM de Elaina
 * `src/Utils/html-multiplayer.js` (95 líneas, SHA de blob GitHub
 * `1cd18007f1b2e76f781d1e8ab8837628915bb2d4`).
 *
 * Elaina Baileys maintained distribution. Upstream notices and license are
 * preserved in LICENSE and NOTICE.md.
 *
 * IMPORTANTE: Elaina solo genera el CLIENTE. El servidor relay `wss://`
 * lo debe poner el bot: un servidor WebSocket que acepte conexiones,
 * agrupe por `room`, reenvíe cada `{ room, seat, data }` a los demás
 * miembros de la sala y gestione `join`/`seat`. Sin ese relay no hay
 * multijugador: el preámbulo solo es un cliente que apunta a una URL que
 * alguien tiene que servir.
 *
 * Sin dependencias externas.
 */

/** Opciones del preámbulo multijugador. */
export interface HtmlMultiplayerOptions {
	/** URL del relay WebSocket. Debe ser `wss://` (la página no es un contexto seguro). */
	url: string
	/** Identificador de la sala (no vacío). */
	room: string
	/** Asiento/jugador dentro de la sala (opcional). */
	seat?: string | null
	/** Espera inicial entre reintentos de reconexión (ms). */
	reconnectMs?: number
	/** Espera máxima entre reintentos de reconexión (ms). */
	maxReconnectMs?: number
}

/** Escapa `<` y `>` en el JSON inyectado para que no rompa el `<script>`. */
const escapeForScript = (value: unknown): string =>
	JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')

/**
 * Devuelve un `<script>` que expone `window.room`:
 * - `room.room`, `room.seat`, `room.connected`
 * - `room.send(payload)`: envía `{ room, seat, data: payload }`; si no hay conexión, encola.
 * - `room.on(fn)`: suscribe un listener `(kind, detail)`; devuelve la función para desuscribirse.
 * - `room.close()`: cierra y marca cerrado.
 * Al conectar envía `{ join: room, seat }` y vacía la cola; reconecta con
 * backoff exponencial; al ocultarse la página cierra el socket y al volver
 * reconecta.
 */
export const htmlMultiplayerPrelude = (
	{ url, room, seat, reconnectMs = 1500, maxReconnectMs = 15000 }: HtmlMultiplayerOptions = {} as HtmlMultiplayerOptions
): string => {
	if (typeof url !== 'string' || !url.startsWith('wss://')) {
		throw new TypeError('htmlMultiplayerPrelude requires a wss:// url, since the page is not a secure context')
	}

	if (typeof room !== 'string' || room.trim() === '') {
		throw new TypeError('htmlMultiplayerPrelude requires a non-empty room id')
	}

	const config = escapeForScript({ url, room, seat: seat ?? null, reconnectMs, maxReconnectMs })

	return `<script>
(function () {
  var cfg = ${config};
  var listeners = [];
  var queue = [];
  var sock = null;
  var backoff = cfg.reconnectMs;
  var closed = false;

  var api = {
    room: cfg.room,
    seat: cfg.seat,
    connected: false,
    send: function (payload) {
      var frame = JSON.stringify({ room: cfg.room, seat: cfg.seat, data: payload });
      if (sock && sock.readyState === 1) sock.send(frame); else queue.push(frame);
    },
    on: function (fn) { listeners.push(fn); return function () { listeners = listeners.filter(function (f) { return f !== fn }) } },
    close: function () { closed = true; if (sock) try { sock.close() } catch (e) {} }
  };

  function emit(kind, detail) {
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](kind, detail) } catch (e) {}
    }
  }

  function open() {
    if (closed || (sock && (sock.readyState === 0 || sock.readyState === 1))) return;
    try { sock = new WebSocket(cfg.url) } catch (e) { emit('error', e); return schedule() }

    sock.onopen = function () {
      backoff = cfg.reconnectMs;
      api.connected = true;
      sock.send(JSON.stringify({ join: cfg.room, seat: cfg.seat }));
      while (queue.length && sock.readyState === 1) sock.send(queue.shift());
      emit('open', null);
    };
    sock.onmessage = function (event) {
      var parsed = event.data;
      try { parsed = JSON.parse(event.data) } catch (e) {}
      emit('message', parsed);
    };
    sock.onclose = function (event) {
      api.connected = false;
      emit('close', event.code);
      schedule();
    };
    sock.onerror = function () { api.connected = false };
  }

  function schedule() {
    if (closed || document.hidden) return;
    setTimeout(open, backoff);
    backoff = Math.min(backoff * 2, cfg.maxReconnectMs);
  }

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      if (sock) try { sock.close() } catch (e) {}
    } else if (!closed) {
      backoff = cfg.reconnectMs;
      open();
    }
  });

  window.addEventListener('pagehide', function () { api.close() });

  window.room = api;
  open();
})();
</script>
`
}

/** Antepone el preámbulo multijugador al HTML dado. */
export const withHtmlMultiplayer = (html: string, options: HtmlMultiplayerOptions): string => {
	if (typeof html !== 'string' || html.trim() === '') {
		throw new TypeError('withHtmlMultiplayer requires an HTML string')
	}

	return htmlMultiplayerPrelude(options) + html
}
