export type TinyImagePreview = { blurHash: string; dominantColor: string };

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~';
const encode83 = (value: number, length: number): string => {
  let output = '';
  for (let i = length - 1; i >= 0; i--) output += DIGITS[Math.floor(value / 83 ** i) % 83];
  return output;
};
const linear = (value: number): number => {
  const v = value / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};
const srgb = (value: number): number => {
  const v = Math.min(1, Math.max(0, value));
  return Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));
};
const quantize = (value: number, scale: number): number =>
  Math.min(18, Math.max(0, Math.floor(Math.sign(value) * Math.sqrt(Math.abs(value) / scale) * 9 + 9.5)));

export function encodeTinyImagePreview(rgb: Uint8Array, width: number, height: number): TinyImagePreview {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      width > 32 || height > 32 || rgb.length !== width * height * 3) throw new Error('Invalid bounded RGB preview');
  const cx = width > height ? 4 : 3;
  const cy = height > width ? 4 : 3;
  const pixels = width * height;
  const values = Float64Array.from(rgb, linear);
  const factors: number[][] = [];
  const colors = new Map<number, { count: number; r: number; g: number; b: number }>();
  for (let i = 0; i < rgb.length; i += 3) {
    const [r, g, b] = [rgb[i], rgb[i + 1], rgb[i + 2]];
    const key = ((r >> 4) << 8) + ((g >> 4) << 4) + (b >> 4);
    const bucket = colors.get(key) ?? { count: 0, r: 0, g: 0, b: 0 };
    bucket.count++; bucket.r += r; bucket.g += g; bucket.b += b;
    colors.set(key, bucket);
  }
  for (let j = 0; j < cy; j++) for (let i = 0; i < cx; i++) {
    const sum = [0, 0, 0];
    const normalization = i === 0 && j === 0 ? 1 : 2;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const basis = normalization * Math.cos(Math.PI * i * x / width) * Math.cos(Math.PI * j * y / height);
      const offset = 3 * (x + y * width);
      for (let c = 0; c < 3; c++) sum[c] += basis * values[offset + c];
    }
    factors.push(sum.map(value => value / pixels));
  }
  const dc = factors[0];
  const ac = factors.slice(1);
  const max = Math.max(0, ...ac.flatMap(factor => factor.map(Math.abs)));
  const quantizedMax = Math.min(82, Math.max(0, Math.floor(max * 166 - 0.5)));
  const scale = (quantizedMax + 1) / 166;
  const dcValue = (srgb(dc[0]) << 16) | (srgb(dc[1]) << 8) | srgb(dc[2]);
  let blurHash = encode83((cx - 1) + (cy - 1) * 9, 1) + encode83(quantizedMax, 1) + encode83(dcValue, 4);
  for (const [r, g, b] of ac) blurHash += encode83(quantize(r, scale) * 361 + quantize(g, scale) * 19 + quantize(b, scale), 2);
  const dominant = [...colors.values()].reduce((best, current) => current.count > best.count ? current : best);
  const dominantColor = '#' + [dominant.r, dominant.g, dominant.b].map(value =>
    Math.round(value / dominant.count).toString(16).padStart(2, '0')).join('');
  return { blurHash, dominantColor };
}
