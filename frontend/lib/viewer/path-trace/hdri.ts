"use client";

/**
 * Opening an HDRI (Radiance `.hdr`) for Render's environment. Read here, in
 * the browser, from the file the user picked; it is never uploaded or saved.
 * three's own reader does the decoding, imported only when a file is opened.
 */

import * as THREE from "three";

import type { RenderHdri } from "./settings-store";

/** A 16k × 8k HDRI is ~200 MB of RGBE; past this the tab would struggle to decode it. */
export const MAX_HDRI_BYTES = 256 * 1024 * 1024;

export class HdriError extends Error {
  constructor(readonly reason: "tooLarge" | "unreadable") {
    super(reason);
  }
}

export async function readHdri(file: File): Promise<RenderHdri> {
  if (file.size > MAX_HDRI_BYTES) throw new HdriError("tooLarge");
  const { HDRLoader } = await import("three/examples/jsm/loaders/HDRLoader.js");
  let parsed: { width: number; height: number; data: ArrayLike<number> } | null;
  try {
    parsed = new HDRLoader().setDataType(THREE.FloatType).parse(await file.arrayBuffer()) as typeof parsed;
  } catch {
    throw new HdriError("unreadable");
  }
  if (!parsed || !parsed.width || !parsed.height || !(parsed.data instanceof Float32Array)) {
    throw new HdriError("unreadable");
  }
  const texture = new THREE.DataTexture(parsed.data, parsed.width, parsed.height, THREE.RGBAFormat, THREE.FloatType);
  // As three's own `HDRLoader.load` sets them up, which is the orientation
  // MuTracer's three.js adapter follows.
  texture.flipY = true;
  texture.mapping = THREE.EquirectangularReflectionMapping;
  texture.colorSpace = THREE.LinearSRGBColorSpace;
  texture.needsUpdate = true;
  return { name: file.name, texture };
}
