// Scale the shortest lossless decimal representation of the kernel value and the two input
// strings to a common integer precision. Rounding for a readout must never change a verdict.
function decimal(text: string) {
  const [mantissa, exponent] = text.split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  return { digits: BigInt(whole + fraction), places: fraction.length - Number(exponent ?? 0) };
}

export function checkDimension(measured: number, design: string, tolerance: string) {
  const inputs = [design.trim(), tolerance.trim()];
  if (!Number.isFinite(measured) || measured < 0 ||
      inputs.some(text => text.length > 64 || !/^(?:\d+\.?\d*|\.\d+)$/.test(text))) return null;
  const values = [String(measured), ...inputs].map(decimal);
  const places = Math.max(2, ...values.map(value => value.places));
  const [actual, nominal, allowed] = values.map(value => value.digits * 10n ** BigInt(places - value.places));
  const delta = actual - nominal;
  const absolute = delta < 0n ? -delta : delta;
  const digits = absolute.toString().padStart(places + 1, "0");
  const fraction = digits.slice(-places).replace(/0+$/, "").padEnd(2, "0");
  const deviation = delta === 0n ? "0" : (delta < 0n ? "−" : "+") + digits.slice(0, -places) + "." + fraction;
  return { deviation, pass: absolute <= allowed };
}
