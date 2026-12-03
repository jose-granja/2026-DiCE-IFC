"use client";

/**
 * A 360° photograph as three.js geometry and texture, for both ways of looking
 * at one: on its own (`PanoramaViewer`'s photo view) and laid over the model
 * from where it was taken (`renderer.enterPanorama`).
 */

import * as THREE from "three";

import { rotate, sphericalDirection, type PanoramaPhoto } from "@/lib/pointcloud/e57-images";

/**
 * A unit sphere in the scene's frame: each pixel's direction in the image's
 * frame (`sphericalDirection`), turned by the image's pose, Z-up to Y-up as the
 * points are (`(x, z, −y)`), then by the cloud's own turn in the scene. A
 * partial panorama covers only its part of the sphere.
 */
export function panoramaGeometry(photo: PanoramaPhoto, rotationY: number): THREE.BufferGeometry {
  const across = Math.min(1, (photo.width * photo.pixelWidth) / (2 * Math.PI));
  const down = Math.min(1, (photo.height * photo.pixelHeight) / Math.PI);
  const columns = Math.max(8, Math.ceil(128 * across));
  const rows = Math.max(4, Math.ceil(64 * down));
  const cos = Math.cos(rotationY);
  const sin = Math.sin(rotationY);

  const positions = new Float32Array((columns + 1) * (rows + 1) * 3);
  const uvs = new Float32Array((columns + 1) * (rows + 1) * 2);
  for (let j = 0, v = 0; j <= rows; j += 1) {
    for (let i = 0; i <= columns; i += 1, v += 1) {
      const local = sphericalDirection(photo, (i / columns) * photo.width, (j / rows) * photo.height);
      const [fx, fy, fz] = rotate(photo.rotation, local);
      const [x, y, z] = [fx, fz, -fy];
      positions.set([x * cos + z * sin, y, -x * sin + z * cos], v * 3);
      // The bitmap is uploaded top row first (`flipY` off), so v runs down the image.
      uvs.set([i / columns, j / rows], v * 2);
    }
  }
  const indices: number[] = [];
  for (let j = 0; j < rows; j += 1) {
    for (let i = 0; i < columns; i += 1) {
      const a = j * (columns + 1) + i;
      const b = a + columns + 1;
      indices.push(a, b, a + 1, a + 1, b, b + 1);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  return geometry;
}

/**
 * The photograph as a texture, scaled down to what the GPU takes (and at most
 * 8192 px across, a 128 MB texture). The caller owns it: `dispose()` frees the
 * texture and the decoded bitmap.
 */
export async function panoramaTexture(
  blob: Blob,
  photo: Pick<PanoramaPhoto, "width" | "height">,
  gpu: { maxTextureSize: number; maxAnisotropy: number },
): Promise<{ texture: THREE.Texture; dispose: () => void }> {
  const limit = Math.min(gpu.maxTextureSize, 8192);
  const scale = Math.min(1, limit / photo.width, limit / photo.height);
  const options: ImageBitmapOptions =
    scale < 1
      ? { resizeWidth: Math.floor(photo.width * scale), resizeHeight: Math.floor(photo.height * scale), resizeQuality: "high" }
      : {};
  const bitmap = await createImageBitmap(blob, options);
  const texture = new THREE.Texture(bitmap);
  texture.flipY = false;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = gpu.maxAnisotropy;
  texture.needsUpdate = true;
  return {
    texture,
    dispose: () => {
      texture.dispose();
      bitmap.close();
    },
  };
}

/** Where the camera looks from inside a panorama. */
export type PanoramaLook = { yaw: number; pitch: number; fov: number };

export const MIN_PANORAMA_FOV = 20;
export const MAX_PANORAMA_FOV = 100;

/** The scene direction for `look`: yaw 0 faces −Z, and grows turning right. */
export function lookDirection(look: PanoramaLook): THREE.Vector3 {
  const cosPitch = Math.cos(look.pitch);
  return new THREE.Vector3(Math.sin(look.yaw) * cosPitch, Math.sin(look.pitch), -Math.cos(look.yaw) * cosPitch);
}
