// Pairing with a computer running pycode_server.py: parse the link / address it prints.
/** Accepts "wss://host", "https://host", "host:port" … and returns a ws(s) URL. */
export const decode = (v) => {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
};

// Accepts a bare address, a wss:// URL or the whole pairing link (…#remote=wss://…&token=…),
// even with spaces/newlines that messaging apps add when a long link wraps.
export function normalizeServerUrl(url) {
  url = String(url).replace(/\s+/g, "");
  const m = url.match(/[#&?]remote=([^&#]+)/);
  if (m) url = decode(m[1]);
  if (!/^[a-z]+:\/\//i.test(url)) url = (/^(localhost|127\.|\d+\.\d+\.\d+\.\d+)/.test(url) ? "ws://" : "wss://") + url;
  url = url.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
  let u;
  try {
    u = new URL(url);
  } catch {
    u = null;
  }
  if (!u || !/^wss?:$/.test(u.protocol) || !/[.:]|^localhost$/.test(u.host)) {
    throw new Error("that is not a server address. Paste the link the PyCode server printed (it contains wss://…trycloudflare.com)");
  }
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
}

export function tokenFromLink(text) {
  const m = String(text).replace(/\s+/g, "").match(/[#&?]token=([^&#]+)/);
  return m ? decode(m[1]) : null;
}

