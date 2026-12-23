"use strict";
const net = require("node:net");
const dns = require("node:dns");

const block = function () {
  const err = new Error("NETWORK_DENIED_BY_TEST");
  process.stderr.write("NETWORK_ATTEMPT_BLOCKED\n");
  throw err;
};

net.Socket.prototype.connect = block;
net.connect = block;
net.createConnection = block;
dns.lookup = block;
dns.resolve = block;
dns.resolve4 = block;
dns.resolve6 = block;

globalThis.fetch = function (url) {
  process.stderr.write("FETCH_ATTEMPT_BLOCKED " + String(url) + "\n");
  return Promise.reject(new Error("NETWORK_DENIED_BY_TEST"));
};
