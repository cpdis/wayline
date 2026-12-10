import { describe, expect, it } from 'vitest';
import { avatarUrl, isAvatarRef, readJpegSize, toAvatarRef } from './avatar';
import { jpegHeader } from './avatarTestKit';

const CHROME_JPEG_16PX =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/4gHYSUNDX1BST0ZJTEUAAQEAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADb/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAQABADASIAAhEBAxEB/8QAFgABAQEAAAAAAAAAAAAAAAAABQAD/8QAFhABAQEAAAAAAAAAAAAAAAAAAwBh/8QAFAEBAAAAAAAAAAAAAAAAAAAABP/EABcRAQADAAAAAAAAAAAAAAAAAAUAITH/2gAMAwEAAhEDEQA/ANnaPdtp22Odtmkk5UYijtz/2Q==';

const OWNER = 'a'.repeat(32);
const VERSION = '0123456789abcdef';

describe('avatar refs', () => {
  it('accepts exactly owner/version in lowercase hex', () => {
    expect(isAvatarRef(`${OWNER}/${VERSION}`)).toBe(true);
    expect(avatarUrl(`${OWNER}/${VERSION}`)).toBe(`/api/avatar/${OWNER}/${VERSION}`);
  });

  it('rejects anything that could point somewhere else', () => {
    for (const bad of [
      '',
      OWNER,
      `${OWNER}/${VERSION}/x`,
      `${OWNER.toUpperCase()}/${VERSION}`,
      `${OWNER}/${VERSION}?x=1`,
      `../${OWNER}/${VERSION}`,
      `https://evil.example/${OWNER}/${VERSION}`,
      `${OWNER}/${VERSION}\n`,
      null,
      42,
      { ref: `${OWNER}/${VERSION}` },
    ]) {
      expect(isAvatarRef(bad)).toBe(false);
      expect(toAvatarRef(bad)).toBeNull();
    }
  });
});

describe('readJpegSize', () => {
  it('reads the declared size from baseline and progressive frame headers', () => {
    expect(readJpegSize(jpegHeader(256, 256))).toEqual({ width: 256, height: 256 });
    expect(readJpegSize(jpegHeader(640, 480, 0xc2))).toEqual({ width: 640, height: 480 });
    expect(readJpegSize(jpegHeader(60000, 60000))).toEqual({ width: 60000, height: 60000 });
  });

  it('reads a real browser-encoded JPEG, colour profile segment and all', () => {
    // 16 px square from Chrome's canvas.toBlob: JFIF, a 472-byte ICC profile, two quantisation
    // tables, then the frame header.
    const real = Uint8Array.from(atob(CHROME_JPEG_16PX), (ch) => ch.charCodeAt(0));
    expect(readJpegSize(real)).toEqual({ width: 16, height: 16 });
  });

  it('skips fill bytes and standalone markers before the frame header', () => {
    const header = jpegHeader(32, 16);
    const padded = new Uint8Array([0xff, 0xd8, 0xff, 0xff, 0xd0, ...header.slice(2)]);
    expect(readJpegSize(padded)).toEqual({ width: 32, height: 16 });
  });

  it('returns null for other formats and for broken JPEGs', () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
    const gif = new TextEncoder().encode('GIF89a');
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>');
    expect(readJpegSize(png)).toBeNull();
    expect(readJpegSize(gif)).toBeNull();
    expect(readJpegSize(svg)).toBeNull();
    expect(readJpegSize(new Uint8Array(0))).toBeNull();
    // Starts like a JPEG but reaches image data without a frame header.
    expect(readJpegSize(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0x00]))).toBeNull();
    // Frame header cut off before the size.
    expect(readJpegSize(jpegHeader(256, 256).slice(0, 14))).toBeNull();
    // A segment length that runs past the end.
    expect(readJpegSize(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff, 0x00, 0x00]))).toBeNull();
    // Zero size and a length too short to be a segment.
    expect(readJpegSize(jpegHeader(0, 10))).toBeNull();
    expect(readJpegSize(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, 0x00, 0x00]))).toBeNull();
  });
});
