/* bt-printer.js — Web Bluetooth + ESC/POS thermal receipt printing */

// Common BLE printer services. acceptAllDevices lets the browser list any nearby device.
const PRINTER_SERVICES = [
  0x18f0,                                     // standard printer service
  0xff00, 0xffe0, 0xfff0,                     // common cheap-printer services
  "e7810a71-73ae-499d-8c15-faa9aef0c3f2"      // used by some vendors
];

const CHUNK_BYTES = 120;  // small chunks keep cheap printers from dropping data
const CHUNK_DELAY_MS = 25;
const enc = new TextEncoder();
let device = null;
let characteristic = null;

export function isBluetoothPrintSupported() {
  return typeof navigator !== "undefined" && !!navigator.bluetooth && window.isSecureContext;
}

/* Must be called from a user gesture (click). requestDevice is the first call. */
async function connectPrinter() {
  if (characteristic && device?.gatt?.connected) return characteristic;

  if (!device) {
    device = await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: PRINTER_SERVICES
    });
    device.addEventListener("gattserverdisconnected", () => { characteristic = null; });
  }

  const server = await device.gatt.connect();
  const services = await server.getPrimaryServices();

  for (const svc of services) {
    const chars = await svc.getCharacteristics();
    const writable = chars.find(c => c.properties.writeWithoutResponse || c.properties.write);
    if (writable) {
      characteristic = writable;
      return characteristic;
    }
  }
  throw new Error("No writable printer characteristic found");
}

export async function pairPrinter() {
  await connectPrinter();
  return device?.name || "Printer";
}

async function writeAll(char, data) {
  const noResponse = !!char.properties.writeWithoutResponse;
  for (let i = 0; i < data.length; i += CHUNK_BYTES) {
    const slice = data.subarray(i, i + CHUNK_BYTES);
    if (noResponse) await char.writeValueWithoutResponse(slice);
    else await char.writeValueWithResponse(slice);
    await new Promise(r => setTimeout(r, CHUNK_DELAY_MS));
  }
}

/* ---------- ESC/POS receipt builder ---------- */
const ascii = (s) => String(s ?? "")
  .replace(/₱/g, "P")
  .replace(/[×]/g, "x")
  .replace(/[^\x20-\x7E]/g, "?");

const money = (n) => "PHP " + Number(n || 0).toFixed(2);

function concat(arrs) {
  const total = arrs.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}

/**
 * @param d  receipt data: { items:[{name,qty,price}], total, cash, change,
 *           receiptNum, date, cashier, paymentMode, customerName }
 * @param opts { width: 32 (58mm paper) | 48 (80mm paper), storeName, tagline }
 */
export function buildReceiptBytes(d, { width = 32, storeName = "", tagline = "" } = {}) {
  const W = width;
  const parts = [];
  const cmd = (...b) => parts.push(Uint8Array.from(b));
  const text = (s) => parts.push(enc.encode(ascii(s)));
  const line = (s = "") => { text(s); cmd(0x0a); };
  const align = (center) => cmd(0x1b, 0x61, center ? 1 : 0);
  const bold = (on) => cmd(0x1b, 0x45, on ? 1 : 0);
  const big = (on) => cmd(0x1d, 0x21, on ? 0x11 : 0x00);
  const sep = "-".repeat(W);
  const pad = (left, right) => {
    const space = Math.max(1, W - left.length - right.length);
    return left + " ".repeat(space) + right;
  };
  const wrap = (s) => {
    const out = [];
    let t = ascii(s);
    while (t.length > W) { out.push(t.slice(0, W)); t = t.slice(W); }
    out.push(t);
    return out;
  };

  cmd(0x1b, 0x40); // init

  align(true);
  bold(true); big(true);
  line(storeName || "RECEIPT");
  big(false); bold(false);
  if (tagline) line(tagline);
  align(false);

  line(sep);
  const dateStr = d.date instanceof Date ? d.date.toLocaleString() : "";
  line("Date: " + dateStr);
  line("Receipt #: " + d.receiptNum);
  line("Cashier: " + (d.cashier || "-"));
  if (d.paymentMode === "credit") line("Customer: " + (d.customerName || "-"));
  line(sep);

  for (const it of d.items) {
    wrap(it.name).forEach(l => line(l));
    const qty = Number(it.qty) || 0;
    const lineTotal = qty * (Number(it.price) || 0);
    line(pad(`  ${qty} x ${money(it.price)}`, money(lineTotal)));
  }

  line(sep);
  bold(true);
  line(pad("TOTAL", money(d.total)));
  bold(false);
  if (d.paymentMode === "credit") {
    line(pad("UTANG (Credit)", money(d.total)));
  } else {
    line(pad("Cash", money(d.cash)));
    line(pad("Change", money(d.change)));
  }
  line(sep);

  align(true);
  line("Thank you for your purchase!");
  line("Please come again");
  align(false);

  cmd(0x1b, 0x64, 4);                // feed 4 lines
  cmd(0x1d, 0x56, 0x42, 0x00);       // partial cut (ignored by printers without a cutter)

  return concat(parts);
}

export async function printReceiptBluetooth(data, opts = {}) {
  const char = await connectPrinter();
  await writeAll(char, buildReceiptBytes(data, opts));
}