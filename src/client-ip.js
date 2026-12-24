import { isIP } from "node:net";

// Express walks X-Forwarded-For from the socket through configured proxies.
// Never use an unverified X-Real-IP or an arbitrary string as a bucket key.
export function clientIp(req) {
  const ip = req.ip;
  return isIP(ip) ? ip : req.socket.remoteAddress;
}
