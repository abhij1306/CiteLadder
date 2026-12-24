const SAMPLE_PIXELS = 24;
const SOLID_ALPHA = 128;
const DARK_LUMINANCE = 0.25;
const OPAQUE_COVER = 0.9;

export function isDarkOnClear(rgba: Uint8ClampedArray): boolean {
  let solid = 0;
  for (let at = 0; at < rgba.length; at += 4) {
    const [red = 0, green = 0, blue = 0, alpha = 0] = rgba.subarray(at, at + 4);
    if (alpha < SOLID_ALPHA) continue;
    if ((0.2126 * red + 0.7152 * green + 0.0722 * blue) / 255 > DARK_LUMINANCE) return false;
    solid += 1;
  }
  return solid > 0 && solid / (rgba.length / 4) < OPAQUE_COVER;
}

const inkBySource = new Map<string, boolean>();

export const knownDarkLogo = (src: string): boolean => inkBySource.get(src) ?? false;

export function readDarkLogo(image: HTMLImageElement, src: string): boolean {
  const known = inkBySource.get(src);
  if (known !== undefined) return known;
  if (new URL(src, location.href).origin !== location.origin) return false;
  const canvas = document.createElement('canvas');
  canvas.width = SAMPLE_PIXELS;
  canvas.height = SAMPLE_PIXELS;
  const context = canvas.getContext('2d');
  if (!context) return false;
  context.drawImage(image, 0, 0, SAMPLE_PIXELS, SAMPLE_PIXELS);
  const dark = isDarkOnClear(context.getImageData(0, 0, SAMPLE_PIXELS, SAMPLE_PIXELS).data);
  inkBySource.set(src, dark);
  return dark;
}
