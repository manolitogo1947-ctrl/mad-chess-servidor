// Servidor de salas de Mad Chess (por internet, con codigo de sala).
// No necesita instalar nada: solo Node.js 18 o mas nuevo.
//   node servidor.js          -> escucha en el puerto 8080 (o en $PORT)
// El juego se conecta por WebSocket. Mensajes (JSON):
//   cliente -> {"accion":"crear"}                  servidor -> {"accion":"codigo","codigo":"K7Q2"}
//   cliente -> {"accion":"unirse","codigo":"K7Q2"} servidor -> {"accion":"listo"} (a los dos)
//   cliente -> {"accion":"datos","datos":{...}}    servidor -> lo mismo al otro jugador
//   servidor -> {"accion":"rival_salio"} / {"accion":"error","texto":"..."}
"use strict";
const http = require("http");
const crypto = require("crypto");

const PUERTO = process.env.PORT || 8080;
const LETRAS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const salas = new Map(); // codigo -> {anfitrion, invitado}

function nuevoCodigo() {
  for (;;) {
    let c = "";
    for (let i = 0; i < 4; i++) c += LETRAS[crypto.randomInt(LETRAS.length)];
    if (!salas.has(c)) return c;
  }
}

// --- WebSocket minimo (RFC 6455): solo mensajes de texto ---
function enviar(sock, objeto) {
  if (!sock || sock.destroyed) return;
  const datos = Buffer.from(JSON.stringify(objeto));
  let cabecera;
  if (datos.length < 126) {
    cabecera = Buffer.from([0x81, datos.length]);
  } else if (datos.length < 65536) {
    cabecera = Buffer.alloc(4);
    cabecera[0] = 0x81; cabecera[1] = 126; cabecera.writeUInt16BE(datos.length, 2);
  } else {
    cabecera = Buffer.alloc(10);
    cabecera[0] = 0x81; cabecera[1] = 127; cabecera.writeBigUInt64BE(BigInt(datos.length), 2);
  }
  sock.write(Buffer.concat([cabecera, datos]));
}

function marco(sock, codigoOp, datos) {
  if (sock.destroyed) return;
  sock.write(Buffer.concat([Buffer.from([0x80 | codigoOp, datos.length]), datos]));
}

// Lee todos los marcos completos del buffer; devuelve lo que sobro.
function leerMarcos(sock, buf, alMensaje) {
  while (buf.length >= 2) {
    const op = buf[0] & 0x0f;
    const conMascara = (buf[1] & 0x80) !== 0;
    let largo = buf[1] & 0x7f;
    let pos = 2;
    if (largo === 126) { if (buf.length < 4) break; largo = buf.readUInt16BE(2); pos = 4; }
    else if (largo === 127) { if (buf.length < 10) break; largo = Number(buf.readBigUInt64BE(2)); pos = 10; }
    if (largo > 1 << 20) { sock.destroy(); return Buffer.alloc(0); }
    const mascara = conMascara ? buf.slice(pos, pos + 4) : null;
    if (conMascara) pos += 4;
    if (buf.length < pos + largo) break;
    const datos = Buffer.from(buf.slice(pos, pos + largo));
    if (mascara) for (let i = 0; i < datos.length; i++) datos[i] ^= mascara[i % 4];
    buf = buf.slice(pos + largo);
    if (op === 0x8) { marco(sock, 0x8, Buffer.alloc(0)); sock.end(); return Buffer.alloc(0); }
    if (op === 0x9) { marco(sock, 0xa, datos); continue; }
    if (op === 0x1) alMensaje(datos.toString("utf8"));
  }
  return buf;
}

function salir(sock) {
  const codigo = sock.codigo;
  if (!codigo || !salas.has(codigo)) return;
  const sala = salas.get(codigo);
  const otro = sala.anfitrion === sock ? sala.invitado : sala.anfitrion;
  salas.delete(codigo);
  if (otro) { enviar(otro, { accion: "rival_salio" }); otro.codigo = null; }
}

function alMensaje(sock, texto) {
  let m;
  try { m = JSON.parse(texto); } catch { return; }
  if (m.accion === "crear") {
    salir(sock);
    const codigo = nuevoCodigo();
    salas.set(codigo, { anfitrion: sock, invitado: null });
    sock.codigo = codigo;
    enviar(sock, { accion: "codigo", codigo });
  } else if (m.accion === "unirse") {
    const codigo = String(m.codigo || "").toUpperCase().trim();
    const sala = salas.get(codigo);
    if (!sala) return enviar(sock, { accion: "error", texto: "No existe una sala con ese código." });
    if (sala.invitado) return enviar(sock, { accion: "error", texto: "Esa sala ya está llena." });
    sala.invitado = sock;
    sock.codigo = codigo;
    enviar(sala.anfitrion, { accion: "listo", rol: "anfitrion" });
    enviar(sock, { accion: "listo", rol: "invitado" });
  } else if (m.accion === "datos") {
    const sala = salas.get(sock.codigo);
    if (!sala) return;
    const otro = sala.anfitrion === sock ? sala.invitado : sala.anfitrion;
    enviar(otro, { accion: "datos", datos: m.datos });
  } else if (m.accion === "salir") {
    salir(sock);
  }
}

const servidor = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Servidor de Mad Chess funcionando. Salas abiertas: " + salas.size + "\n");
});

servidor.on("upgrade", (req, sock) => {
  const clave = req.headers["sec-websocket-key"];
  if (!clave) { sock.destroy(); return; }
  const acepta = crypto.createHash("sha1").update(clave + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + acepta + "\r\n\r\n");
  sock.setNoDelay(true);
  let buf = Buffer.alloc(0);
  sock.on("data", (trozo) => { buf = leerMarcos(sock, Buffer.concat([buf, trozo]), (t) => alMensaje(sock, t)); });
  sock.on("close", () => salir(sock));
  sock.on("error", () => salir(sock));
  // Ping cada 25 s para que los hostings no corten la conexion por inactividad.
  const latido = setInterval(() => marco(sock, 0x9, Buffer.alloc(0)), 25000);
  sock.on("close", () => clearInterval(latido));
});

servidor.listen(PUERTO, () => console.log("Mad Chess: servidor de salas en el puerto " + PUERTO));
