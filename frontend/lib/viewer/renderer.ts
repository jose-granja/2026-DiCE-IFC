"use client";

/**
 * The federated 3D renderer, on three.js/WebGL.
 *
 * WebGL, not WebGPU, is the shipped path — ADR 001 requires the fallback from
 * day one and forbids requiring WebGPU. {@link detectWebGpu} exists so the UI
 * can say what the machine supports, not so this class can branch on it.
 *
 * ## Why meshes are batched
 *
 * A 200 MB model is ~300 000 elements. One `THREE.Mesh` each would mean 300 000
 * draw calls and 300 000 JS objects — the tab would freeze building the scene
 * before it ever rendered a frame. So each model's meshes are concatenated into
 * a handful of large `BufferGeometry` batches, and per-entity behaviour is
 * recovered from a per-vertex `expressId` attribute:
 *
 *   - **picking** — raycast hits a batch, read the face's first vertex, look up
 *     its `expressId`;
 *   - **selection / colouring** — write the per-vertex colour attribute;
 *   - **hiding / isolating** — rebuild the batch's index buffer to omit the
 *     hidden entities' triangles. O(n) per change, but visibility changes are
 *     user-driven and rare, whereas a per-frame cost would not be.
 */

import * as THREE from "three";
import { contextFeatureAt, type ContextGeometry, type ContextFeature, type ContextFeatureRange } from "@/lib/georef/context-geometry";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { OrbitPivot } from "./orbit-pivot";
import { nearestVertexInWindow, windowCameraPosition, zoomWindow, type WindowBounds, type WindowCorner } from "./zoom-window";
import { flyKeyFor, flySpeed, flyStep, keyBelongsToTarget, type FlyKey } from "./fly-keys";
import { DEFAULT_CONTEXT_APPEARANCE, contextColourGroups, contextFeatureHidden, contextPropertyValue, contextValueKey, contextVisibleIndices, type ContextAppearance } from "./context-appearance";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { LineSegments2 } from "three/examples/jsm/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/examples/jsm/lines/LineSegmentsGeometry.js";

import { getGlobeCanvas } from "./globe-canvas";
import type { Globe } from "./globe";
import type { WgsPoint } from "@/lib/georef/transform";
import {
  MIN_NEAR,
  nearForDistance,
  orthographicPlanes,
  perspectiveDistance,
  perspectiveFitDistance,
  perspectiveViewHeight,
  standardViewDirection,
  type CameraProjection,
  type StandardView,
} from "./camera";

/**
 * Far plane while a 3D tile set is loaded.
 *
 * Comfortably past the far side of the ellipsoid (~12 742 km), so a tileset's
 * planet-scale root bounding volume is inside the frustum wherever the camera
 * is standing. The logarithmic depth buffer is what makes this affordable.
 */
const EARTH_SCALE_FAR = 40_000_000;

import type { AnnotationGeometry, GridGeometry, MeshView, Vec3 } from "@/lib/ifc/types";
import { AnnotationLayer } from "./annotation-layer";
import { GridLayer } from "./grid-layer";
import { DEFAULT_ANNOTATION_LINE_WIDTH } from "./annotation-line-width";
import { cutRegions } from "./section-cut";
import { DEFAULT_EDGE_COLOUR, DEFAULT_EDGE_WIDTH } from "./edges";
import { PointCloudEdl, POINT_CLOUD_EDL_LAYER } from "./point-edl";
import { buildPointIndex, pickPointOnRay, type PointIndex } from "./point-pick";
import { DEFAULT_POINT_SIZE } from "./pointcloud-store";
import { ifcToRender } from "./federation";
import { imageKey } from "./container";
import { anchorAtTargetDepth, scaleAbout, wheelZoomFactor } from "./cursor-zoom";
import { globeShadowCaster, type Footprint } from "./globe-shadow-caster";
import {
  DEFAULT_LIGHT_PRESET,
  DEFAULT_SUN_AZIMUTH,
  LIGHT_RIGS,
  sunDirection,
  type LightPreset,
} from "./lighting";

/** Light conditions the renderer is drawn under (`lighting.ts`). */
export type LightingOptions = {
  preset: LightPreset;
  /** Degrees round the vertical from +Z toward +X. */
  sunAzimuth: number;
  /** Degrees above the horizon. */
  sunElevation: number;
  shadows: boolean;
};
import {
  expandVisibleTriangles,
  meshTextureKey,
  mergeMeshes,
  planBatches,
  TRANSLUCENT_OPACITY_SCALE,
  visibleIndices,
  type MergedBatch,
  type VertexSpan,
} from "./batching";
import { computeEnvelopeTriangles, type EnvelopeOptions, type EnvelopeSource } from "./envelope";
import { simplifyCoplanar } from "./envelope-simplify";
import {
  angleLabelPoint,
  boxCentre,
  cross,
  distance,
  dot,
  facePatchCentroid,
  facePatchOutline,
  floodFillCoplanarPatch,
  horizontalMidpoint,
  measurementCorner,
  meshVolume,
  midpoint,
  NEGLIGIBLE_LEG,
  polygonCentroid,
  rotateSectionPlane,
  sectionDirection,
  sectionPlaneCentre,
  sectionRange,
  snapThresholdFor,
  snapToTriangle,
  subtract,
  toClipPlane,
  verticalMidpoint,
  type AngleMeasurement,
  type AreaMeasurement,
  type Measurement,
  type SectionPlane,
  type SnapTargets,
  type SnapTargetType,
  type Triangle,
  type VolumeMeasurement,
} from "./tools";
import {
  DEFAULT_SECTION_CAP_STYLE,
  HATCH_PATTERNS,
  type SectionCapStyle,
} from "./section-cap";

/**
 * Install the colour finishing used by IFC Lite's default material shader.
 *
 * Three's Neutral tone mapper removes a sizeable amount of energy from dark
 * colours. That was the main reason concrete which is mid-grey in IFC Lite
 * rendered almost black here. IFC Lite instead applies a small contrast and
 * saturation lift followed by the ACES fitted curve below. CustomToneMapping
 * lets the standard Three materials keep their clipping, transparency and
 * picking behaviour while using the same finishing curve.
 */
function installIfcLiteToneMapping() {
  const marker = "vec3 CustomToneMapping( vec3 color ) { return color; }";
  const source = THREE.ShaderChunk.tonemapping_pars_fragment;
  if (source.includes("ifcLiteToneMapping")) return;

  THREE.ShaderChunk.tonemapping_pars_fragment = source.replace(
    marker,
    /* glsl */ `
vec3 CustomToneMapping( vec3 color ) {
  // ifcLiteToneMapping
  color *= toneMappingExposure;
  color = max( ( color - 0.5 ) * 1.15 + 0.5, vec3( 0.0 ) );

  const float a = 2.51;
  const float b = 0.03;
  const float c = 2.43;
  const float d = 0.59;
  const float e = 0.14;
  return clamp(
    ( color * ( a * color + b ) ) / ( color * ( c * color + d ) + e ),
    vec3( 0.0 ),
    vec3( 1.0 )
  );
}`,
  );
}

/**
 * Realistic materials (`lib/viewer/realistic/`): one texture array shared by
 * every model material, a tile size per layer, and a switch. Which layer a
 * vertex draws is its `aSurfaceLayer` attribute — 0 for none, layer + 1
 * otherwise — so one batch can mix concrete, brick and timber without a draw
 * call or a material per texture.
 */
export const MAX_SURFACE_LAYERS = 16;

/** `aSurfaceLayer` for the model's own texture: below every realistic layer (0 none, else layer + 1). */
const OWN_TEXTURE_LAYER = -1;

type SurfaceUniforms = {
  uSurfaceMaps: THREE.IUniform<THREE.DataArrayTexture>;
  /**
   * Each layer's relief, linear: normal x and y (OpenGL convention), roughness,
   * ambient occlusion — `lib/viewer/realistic/relief.ts`.
   */
  uSurfaceDetail: THREE.IUniform<THREE.DataArrayTexture>;
  /** Metres one tile of each layer covers, width × height. */
  uSurfaceScale: THREE.IUniform<THREE.Vector2[]>;
  /** Each layer's mean colour, linear RGB. */
  uSurfaceMean: THREE.IUniform<THREE.Vector3[]>;
  uSurfaceOn: THREE.IUniform<number>;
};

/**
 * How far a texture's hue is pulled toward the colour the model gives the
 * element: 0 keeps the photograph's own, 1 matches the model's on average.
 * Its brightness always matches the model's (the lights and tone curve are set
 * for the model's colours, and a photograph's own is mostly how it was lit).
 */
const SURFACE_COLOUR_PULL = 0.6;

/** One texture for the realistic-materials array: RGBA rows, top row first. */
export type SurfaceTextureLayer = {
  pixels: Uint8Array | Uint8ClampedArray;
  size: number;
  /** Metres one tile covers on the model, width × height. */
  metres: [number, number];
  /** The texture's mean colour, linear RGB 0–1. */
  mean: [number, number, number];
  /** Normal x, y, roughness, occlusion: RGBA rows, top row first, `detailSize`². */
  detail: Uint8Array | Uint8ClampedArray;
  detailSize: number;
};

function emptySurfaceMaps(): THREE.DataArrayTexture {
  const texture = new THREE.DataArrayTexture(new Uint8Array(4), 1, 1, 1);
  texture.needsUpdate = true;
  return texture;
}

/** One flat, matte texel. */
function emptySurfaceDetail(): THREE.DataArrayTexture {
  const texture = new THREE.DataArrayTexture(new Uint8Array([128, 128, 230, 255]), 1, 1, 1);
  texture.needsUpdate = true;
  return texture;
}

/** A tiling, mipmapped texture array of `layers`' pixels, all `size`². */
function surfaceArray(
  layers: Array<Uint8Array | Uint8ClampedArray>,
  size: number,
  colorSpace: THREE.ColorSpace,
  anisotropy: number,
): THREE.DataArrayTexture {
  const data = new Uint8Array(size * size * 4 * layers.length);
  layers.forEach((pixels, index) => {
    if (pixels.length !== size * size * 4) throw new Error("Every realistic-material layer must be the same size.");
    data.set(pixels, index * size * size * 4);
  });
  const texture = new THREE.DataArrayTexture(data, size, size, layers.length);
  texture.colorSpace = colorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = anisotropy;
  texture.needsUpdate = true;
  return texture;
}

/** Shared by every model material, so one change restyles all of them. */
type EdgeUniforms = {
  /** Total line width in CSS pixels; 0 hides the edges. */
  uEdgeWidth: THREE.IUniform<number>;
  uEdgeColour: THREE.IUniform<THREE.Color>;
};

/**
 * Add IFC Lite's albedo-aware neutral darkening and saturation adjustment.
 *
 * With `edges`, the same material also draws the geometry's edges. Batches
 * built for it (`mergeMeshes` with `edges`) give every triangle its own three
 * vertices plus a mask of which of its sides are real edges. The vertex stage
 * turns `gl_VertexID % 3` into barycentric coordinates, and the fragment stage
 * darkens pixels within half the line width of a flagged side — a constant
 * on-screen width at any zoom, with no second object or draw call.
 */
function applyIfcLiteMaterialFinish(
  material: THREE.MeshStandardMaterial,
  edges?: EdgeUniforms,
  surface?: SurfaceUniforms,
  ownTexture = false,
) {
  material.onBeforeCompile = (shader) => {
    if (ownTexture) {
      // The model's own texture (`material.map`, once decoded), drawn where
      // `aSurfaceLayer` is OWN_TEXTURE_LAYER — which `repaintColours` clears
      // under a lens, highlight or selection colour, as it clears realistic
      // textures. Its pixels are taken as the model takes its colours: as they
      // are, not decoded from sRGB, so a texture is as light as a colour of the
      // same value. Never combined with `surface`.
      shader.vertexShader = shader.vertexShader
        .replace(
          "#include <common>",
          /* glsl */ `#include <common>
attribute float aSurfaceLayer;
flat varying float vOwnTexture;`,
        )
        .replace(
          "#include <begin_vertex>",
          /* glsl */ `#include <begin_vertex>
vOwnTexture = aSurfaceLayer;`,
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          "#include <common>",
          /* glsl */ `#include <common>
flat varying float vOwnTexture;`,
        )
        // The texture replaces the colour below rather than tinting it.
        .replace("#include <map_fragment>", "");
    }
    if (surface) {
      shader.uniforms.uSurfaceMaps = surface.uSurfaceMaps;
      shader.uniforms.uSurfaceDetail = surface.uSurfaceDetail;
      shader.uniforms.uSurfaceScale = surface.uSurfaceScale;
      shader.uniforms.uSurfaceMean = surface.uSurfaceMean;
      shader.uniforms.uSurfaceOn = surface.uSurfaceOn;
      // Object-space position and normal: the batch's frame is the model's
      // own, in metres, so a texture keeps its real size and stays put on the
      // element as the camera moves.
      shader.vertexShader = shader.vertexShader
        .replace(
          "#include <common>",
          /* glsl */ `#include <common>
attribute float aSurfaceLayer;
flat varying float vSurfaceLayer;
varying vec3 vSurfacePos;
varying vec3 vSurfaceNormal;
// The object's axes in view space, where the lighting is done.
flat varying vec3 vSurfaceAxisX;
flat varying vec3 vSurfaceAxisY;
flat varying vec3 vSurfaceAxisZ;`,
        )
        .replace(
          "#include <begin_vertex>",
          /* glsl */ `#include <begin_vertex>
vSurfaceLayer = aSurfaceLayer;
vSurfacePos = position;
vSurfaceNormal = normal;
vSurfaceAxisX = normalize( ( modelViewMatrix * vec4( 1.0, 0.0, 0.0, 0.0 ) ).xyz );
vSurfaceAxisY = normalize( ( modelViewMatrix * vec4( 0.0, 1.0, 0.0, 0.0 ) ).xyz );
vSurfaceAxisZ = normalize( ( modelViewMatrix * vec4( 0.0, 0.0, 1.0, 0.0 ) ).xyz );`,
        );
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <common>",
        /* glsl */ `#include <common>
precision highp sampler2DArray;
uniform sampler2DArray uSurfaceMaps;
uniform sampler2DArray uSurfaceDetail;
uniform vec2 uSurfaceScale[ ${MAX_SURFACE_LAYERS} ];
uniform vec3 uSurfaceMean[ ${MAX_SURFACE_LAYERS} ];
uniform float uSurfaceOn;
flat varying float vSurfaceLayer;
varying vec3 vSurfacePos;
varying vec3 vSurfaceNormal;
flat varying vec3 vSurfaceAxisX;
flat varying vec3 vSurfaceAxisY;
flat varying vec3 vSurfaceAxisZ;

// A projection's normal-map sample, leaning \`normal\` along the directions the
// image's right (\`t\`) and top (\`g\`) run on the face: each axis less its
// part along the normal, so a slanted face gets the slope it actually has.
vec3 ifcLiteLean( vec3 normal, vec4 detail, vec3 t, vec3 g ) {
  vec2 xy = detail.rg * 2.0 - 1.0;
  float z = sqrt( max( 1.0 - dot( xy, xy ), 0.0 ) );
  return normal * z + xy.x * ( t - normal * dot( normal, t ) ) + xy.y * ( g - normal * dot( normal, g ) );
}`,
      );
    }
    if (edges) {
      shader.uniforms.uEdgeWidth = edges.uEdgeWidth;
      shader.uniforms.uEdgeColour = edges.uEdgeColour;
      shader.vertexShader = shader.vertexShader
        .replace(
          "#include <common>",
          /* glsl */ `#include <common>
attribute float aEdgeMask;
varying vec3 vEdgeBary;
flat varying float vEdgeMask;`,
        )
        .replace(
          "#include <begin_vertex>",
          /* glsl */ `#include <begin_vertex>
int ifcLiteCorner = gl_VertexID % 3;
vEdgeBary = vec3(
  ifcLiteCorner == 0 ? 1.0 : 0.0,
  ifcLiteCorner == 1 ? 1.0 : 0.0,
  ifcLiteCorner == 2 ? 1.0 : 0.0
);
vEdgeMask = aEdgeMask;`,
        );
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <common>",
        /* glsl */ `#include <common>
uniform float uEdgeWidth;
uniform vec3 uEdgeColour;
varying vec3 vEdgeBary;
flat varying float vEdgeMask;`,
      );
    }
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <color_fragment>",
        /* glsl */ `#include <color_fragment>${
          ownTexture
            ? /* glsl */ `
#ifdef USE_MAP
if ( vOwnTexture < -0.5 ) diffuseColor.rgb = texture2D( map, vMapUv ).rgb;
#endif`
            : ""
        }
float ifcLiteBaseGray = dot( diffuseColor.rgb, vec3( 0.299, 0.587, 0.114 ) );
float ifcLiteBaseSaturation = length( diffuseColor.rgb - vec3( ifcLiteBaseGray ) )
  / max( ifcLiteBaseGray, 0.001 );
float ifcLiteWhiteish = 1.0 - smoothstep( 0.0, 0.3, ifcLiteBaseSaturation );
diffuseColor.rgb = mix(
  diffuseColor.rgb,
  diffuseColor.rgb * 0.7,
  ifcLiteWhiteish * 0.4
);${
          surface
            ? /* glsl */ `
// Triplanar: IFC geometry carries no texture coordinates, so the texture is
// projected along each axis and blended by how squarely the face looks down
// it. Only the normal's direction matters (abs), which is just as well — IFC
// normals often disagree in sign with the winding.
bool ifcLiteSurface = uSurfaceOn > 0.5 && vSurfaceLayer > 0.5;
// Each projection's relief sample, and how much it counts; kept for the
// roughness, normal and occlusion stages further down.
vec3 ifcLiteW = vec3( 0.0 );
vec4 ifcLiteDetailX = vec4( 0.5, 0.5, 0.9, 1.0 );
vec4 ifcLiteDetailY = ifcLiteDetailX;
vec4 ifcLiteDetailZ = ifcLiteDetailX;
if ( ifcLiteSurface ) {
  int ifcLiteLayer = int( vSurfaceLayer + 0.5 ) - 1;
  vec2 ifcLiteTile = uSurfaceScale[ ifcLiteLayer ];
  vec3 ifcLiteN = vSurfaceNormal;
  if ( dot( ifcLiteN, ifcLiteN ) < 1e-8 ) ifcLiteN = cross( dFdx( vSurfacePos ), dFdy( vSurfacePos ) );
  ifcLiteW = pow( abs( normalize( ifcLiteN ) ), vec3( 4.0 ) );
  ifcLiteW /= max( ifcLiteW.x + ifcLiteW.y + ifcLiteW.z, 1e-5 );
  float ifcLiteL = float( ifcLiteLayer );
  // Image rows run top-down, so the vertical axis is flipped on walls.
  vec3 ifcLiteUvX = vec3( vec2( vSurfacePos.z, -vSurfacePos.y ) / ifcLiteTile, ifcLiteL );
  vec3 ifcLiteUvY = vec3( vSurfacePos.xz / ifcLiteTile, ifcLiteL );
  vec3 ifcLiteUvZ = vec3( vec2( vSurfacePos.x, -vSurfacePos.y ) / ifcLiteTile, ifcLiteL );
  vec3 ifcLiteTex =
    texture( uSurfaceMaps, ifcLiteUvX ).rgb * ifcLiteW.x +
    texture( uSurfaceMaps, ifcLiteUvY ).rgb * ifcLiteW.y +
    texture( uSurfaceMaps, ifcLiteUvZ ).rgb * ifcLiteW.z;
  ifcLiteDetailX = texture( uSurfaceDetail, ifcLiteUvX );
  ifcLiteDetailY = texture( uSurfaceDetail, ifcLiteUvY );
  ifcLiteDetailZ = texture( uSurfaceDetail, ifcLiteUvZ );
  // Toward the element's own colour, as this material would draw it without
  // the texture (the vertex colour, already finished above). The colours are
  // used as they are, with no decoding from sRGB: the plain model draws them
  // that way, and decoding them again made every texture darker than the
  // element it replaced. Brightness is matched in full, so a textured model
  // is as light as the plain one; the hue only part of the way.
  vec3 ifcLiteWant = max( diffuseColor.rgb, vec3( 0.0 ) );
  vec3 ifcLiteMean = max( uSurfaceMean[ ifcLiteLayer ], vec3( 0.02 ) );
  const vec3 ifcLiteLuma = vec3( 0.2126, 0.7152, 0.0722 );
  float ifcLiteBright = clamp( dot( ifcLiteWant, ifcLiteLuma ) / dot( ifcLiteMean, ifcLiteLuma ), 0.2, 6.0 );
  vec3 ifcLiteHue = clamp( ifcLiteWant / ( ifcLiteMean * ifcLiteBright ), 0.25, 4.0 );
  diffuseColor.rgb = ifcLiteTex * ifcLiteBright * mix( vec3( 1.0 ), ifcLiteHue, ${SURFACE_COLOUR_PULL.toFixed(2)} );
}`
            : ""
        }`,
      )
      .replace(
        "#include <roughnessmap_fragment>",
        surface
          ? /* glsl */ `#include <roughnessmap_fragment>
if ( ifcLiteSurface ) {
  roughnessFactor = clamp(
    ifcLiteDetailX.b * ifcLiteW.x + ifcLiteDetailY.b * ifcLiteW.y + ifcLiteDetailZ.b * ifcLiteW.z,
    0.04, 1.0
  );
}`
          : "#include <roughnessmap_fragment>",
      )
      .replace(
        "#include <normal_fragment_maps>",
        surface
          ? /* glsl */ `#include <normal_fragment_maps>
// Triplanar relief. Flat shading's normal faces the camera, so the relief
// stands out of whichever side is seen. Per projection, the image's right
// and top run along: X — +Z and +Y; Y — +X and −Z; Z — +X and +Y (the same
// coordinates the colour is read with above).
if ( ifcLiteSurface ) {
  normal = normalize(
    ifcLiteLean( normal, ifcLiteDetailX, vSurfaceAxisZ, vSurfaceAxisY ) * ifcLiteW.x +
    ifcLiteLean( normal, ifcLiteDetailY, vSurfaceAxisX, - vSurfaceAxisZ ) * ifcLiteW.y +
    ifcLiteLean( normal, ifcLiteDetailZ, vSurfaceAxisX, vSurfaceAxisY ) * ifcLiteW.z
  );
}`
          : "#include <normal_fragment_maps>",
      )
      .replace(
        "#include <aomap_fragment>",
        surface
          ? /* glsl */ `#include <aomap_fragment>
// Occlusion dims the light from all round (ambient, sky), not the sun's.
if ( ifcLiteSurface ) {
  reflectedLight.indirectDiffuse *=
    ifcLiteDetailX.a * ifcLiteW.x + ifcLiteDetailY.a * ifcLiteW.y + ifcLiteDetailZ.a * ifcLiteW.z;
}`
          : "#include <aomap_fragment>",
      )
      .replace(
        "#include <tonemapping_fragment>",
        /* glsl */ `float ifcLiteLitGray = dot( gl_FragColor.rgb, vec3( 0.299, 0.587, 0.114 ) );
float ifcLiteSaturationBoost = mix( 1.4, 1.1, ifcLiteWhiteish );
${surface ? "// A photograph is already as saturated as it should be.\nif ( ifcLiteSurface ) ifcLiteSaturationBoost = 1.0;\n" : ""}gl_FragColor.rgb = mix(
  vec3( ifcLiteLitGray ),
  gl_FragColor.rgb,
  ifcLiteSaturationBoost
);
// A per-fragment "edge" term used to live here, built from dFdx/dFdy of the
// already-derivative-based flat-shading normal — a second derivative. GPUs
// only guarantee consistent dFdx/dFdy within one 2x2-pixel quad, and a quad
// straddling two triangles (which is most of them, since every flat panel is
// two triangles sharing a diagonal) can return a nonzero value there even
// when both triangles are exactly coplanar. That read as a diagonal stripe
// across every flat face — floor slabs, roof decks — because the fake edge
// fired on ordinary tessellation seams, not just real creases. Flat shading
// already gives each true face its own derivative-based normal and hence its
// own lighting, which is the actual edge cue visible in IFC Lite's reference
// renders (real geometry — mullions, floor breaks — reads as an edge because
// it *is* one, not because a shader painted a line on it).
//
// The edges below are different: which sides are edges is decided on the CPU
// (\`edges.ts\`) and arrives as a flag, and only the distance to a side is
// measured here, from barycentric coordinates that are exact within the
// triangle. Nothing compares neighbouring triangles, so a tessellation seam
// cannot produce one.
${
  edges
    ? `if ( uEdgeWidth > 0.0 ) {
  vec3 ifcLiteFw = max( fwidth( vEdgeBary ), vec3( 1e-6 ) );
  vec3 ifcLiteDist = vEdgeBary / ifcLiteFw;
  float ifcLiteHalf = uEdgeWidth * 0.5;
  int ifcLiteMask = int( vEdgeMask + 0.5 );
  float ifcLiteEdge = 0.0;
  if ( ( ifcLiteMask & 1 ) != 0 ) ifcLiteEdge = max( ifcLiteEdge, 1.0 - smoothstep( ifcLiteHalf - 0.5, ifcLiteHalf + 0.5, ifcLiteDist.x ) );
  if ( ( ifcLiteMask & 2 ) != 0 ) ifcLiteEdge = max( ifcLiteEdge, 1.0 - smoothstep( ifcLiteHalf - 0.5, ifcLiteHalf + 0.5, ifcLiteDist.y ) );
  if ( ( ifcLiteMask & 4 ) != 0 ) ifcLiteEdge = max( ifcLiteEdge, 1.0 - smoothstep( ifcLiteHalf - 0.5, ifcLiteHalf + 0.5, ifcLiteDist.z ) );
  gl_FragColor.rgb = mix( gl_FragColor.rgb, uEdgeColour, ifcLiteEdge );
}
`
    : ""
}#include <tonemapping_fragment>`,
      );
  };
  material.customProgramCacheKey = () =>
    `ifc-lite-material-finish-v4${edges ? "-edges" : ""}${surface ? "-surface" : ""}${ownTexture ? "-own" : ""}`;
  return material;
}

// IFC Lite's default selection blue (#4d99ff). THREE.Color decodes the CSS
// value to linear RGB, which is also the colour-space of our vertex buffers.
const SELECTION_COLOUR = new THREE.Color("#4d99ff");
/** How close to an annotation line a click selects it, in screen pixels. */
const ANNOTATION_PICK_PX = 5;

/** A backdrop dark enough to want light annotation ink. */
function isDark(colour: string): boolean {
  const { r, g, b } = new THREE.Color(colour);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.18;
}
const MEASURE_COLOUR = new THREE.Color("#1b6ea8");
// Angle and area overlays get their own colour: they are still measurement
// annotations (see MEASURE_COLOUR above) but need to read as visually
// distinct kinds of thing at a glance, the way the snap markers' shapes do
// for snap targets.
const ANGLE_COLOUR = new THREE.Color("#e0af68");
const AREA_COLOUR = new THREE.Color("#9ece6a");
const VOLUME_BOX_COLOUR = new THREE.Color("#bb9af7");
const SECTION_MOVE_COLOUR = new THREE.Color("#7aa2f7");
const SECTION_ROTATE_COLOUR = new THREE.Color("#e0af68");
/** Above this many ms per rebuild the fill is hidden while a drag is in flight. */
const SECTION_CAP_SLOW_BUILD_MS = 60;
const ORIGIN_AXIS_COLOURS = {
  x: new THREE.Color("#f7768e"),
  y: new THREE.Color("#9ece6a"),
  z: new THREE.Color("#7aa2f7"),
};
// Requested explicitly as the snap-preview colour: bright yellow, distinct
// from both the placed-point blue above and the orange selection highlight,
// so a hover marker never gets mistaken for either.
const SNAP_PREVIEW_COLOUR = "#FFEA00";

type SnapMarkerShape = "square" | "triangle" | "chevrons";

/**
 * A point-sprite outline texture for one snap marker shape: stroke only, no
 * fill, so the interior stays transparent per the shape spec. Built per
 * renderer instance (in the constructor, alongside the geometry it decorates)
 * rather than at module scope, since it touches `document` — this module is
 * `"use client"`, but nothing stops it being imported in a non-browser
 * environment that never constructs a renderer.
 */
function createSnapMarkerTexture(shape: SnapMarkerShape): THREE.Texture {
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext("2d")!;

  context.strokeStyle = SNAP_PREVIEW_COLOUR;
  context.lineWidth = 6;
  const pad = 12;

  context.beginPath();
  if (shape === "square") {
    context.rect(pad, pad, size - pad * 2, size - pad * 2);
  } else if (shape === "triangle") {
    context.moveTo(size / 2, pad);
    context.lineTo(size - pad, size - pad);
    context.lineTo(pad, size - pad);
    context.closePath();
  } else {
    // Two chevrons squeezing towards the point, after lucide's
    // ChevronsDownUp (24-unit grid: `m7 20 5-5 5 5` and `m7 4 5 5 5-5`),
    // centred on the canvas. Read as "an edge, between these two".
    const scale = (size - pad) / 16;
    const at = (x: number, y: number): [number, number] => [
      size / 2 + (x - 12) * scale,
      size / 2 + (y - 12) * scale,
    ];
    context.lineCap = "round";
    context.lineJoin = "round";
    context.moveTo(...at(7, 4));
    context.lineTo(...at(12, 9));
    context.lineTo(...at(17, 4));
    context.moveTo(...at(7, 20));
    context.lineTo(...at(12, 15));
    context.lineTo(...at(17, 20));
  }
  context.stroke();

  const texture = new THREE.CanvasTexture(canvas);
  texture.needsUpdate = true;
  return texture;
}

/** A small screen-readable label at the end of one model-origin axis. */
function createOriginAxisLabel(
  label: "X" | "Y" | "Z",
  colour: THREE.Color,
): THREE.Sprite {
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const context = canvas.getContext("2d")!;
  context.font = "700 44px system-ui, sans-serif";
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillStyle = `#${colour.getHexString()}`;
  context.fillText(label, 32, 34);

  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map,
      depthTest: false,
      depthWrite: false,
      transparent: true,
      toneMapped: false,
    }),
  );
  sprite.scale.setScalar(0.32);
  sprite.renderOrder = 1001;
  sprite.frustumCulled = false;
  return sprite;
}

/** Where a model's `IfcSite` says it is: a pin with its name beside it. */
const SITE_MARKER_COLOUR = new THREE.Color("#ffb020");

function createSiteMarker(): THREE.Group {
  const marker = new THREE.Group();
  const material = { depthTest: false, depthWrite: false, toneMapped: false } as const;

  const head = new THREE.Mesh(
    new THREE.SphereGeometry(0.1, 16, 12),
    new THREE.MeshBasicMaterial({ color: SITE_MARKER_COLOUR, ...material }),
  );
  head.position.set(0, 0.9, 0);
  head.renderOrder = 1000;
  head.frustumCulled = false;
  marker.add(head);

  // The pin: from the point on the ground up to its head.
  const stem = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 0.9, 0)]),
    new THREE.LineBasicMaterial({ color: SITE_MARKER_COLOUR, ...material }),
  );
  stem.renderOrder = 1000;
  stem.frustumCulled = false;
  marker.add(stem);

  const foot = new THREE.Mesh(
    new THREE.RingGeometry(0.07, 0.12, 20),
    new THREE.MeshBasicMaterial({ color: SITE_MARKER_COLOUR, side: THREE.DoubleSide, ...material }),
  );
  foot.rotation.x = -Math.PI / 2;
  foot.renderOrder = 1000;
  foot.frustumCulled = false;
  marker.add(foot);

  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 64;
  const context = canvas.getContext("2d")!;
  context.font = "700 40px system-ui, sans-serif";
  context.textAlign = "left";
  context.textBaseline = "middle";
  context.lineWidth = 8;
  context.strokeStyle = "rgba(0,0,0,0.75)";
  context.strokeText("IfcSite", 8, 34);
  context.fillStyle = `#${SITE_MARKER_COLOUR.getHexString()}`;
  context.fillText("IfcSite", 8, 34);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  const label = new THREE.Sprite(
    new THREE.SpriteMaterial({ map, transparent: true, ...material }),
  );
  label.scale.set(0.96, 0.24, 1);
  label.center.set(0, 0.5);
  label.position.set(0.18, 0.9, 0);
  label.renderOrder = 1001;
  label.frustumCulled = false;
  marker.add(label);

  marker.visible = false;
  return marker;
}

/**
 * IFC-axis tripod at a model's authored (0,0,0).
 *
 * IFC is Z-up while the renderer is Y-up: IFC +X → render +X, IFC +Y →
 * render -Z, and IFC +Z → render +Y. The familiar red/green/blue labels keep
 * that authored frame visible after the conversion.
 */
function createModelOriginMarker(): THREE.Group {
  const marker = new THREE.Group();
  const axes: Array<{
    label: "X" | "Y" | "Z";
    direction: THREE.Vector3;
    colour: THREE.Color;
  }> = [
    { label: "X", direction: new THREE.Vector3(1, 0, 0), colour: ORIGIN_AXIS_COLOURS.x },
    { label: "Y", direction: new THREE.Vector3(0, 0, -1), colour: ORIGIN_AXIS_COLOURS.y },
    { label: "Z", direction: new THREE.Vector3(0, 1, 0), colour: ORIGIN_AXIS_COLOURS.z },
  ];

  const centre = new THREE.Mesh(
    new THREE.SphereGeometry(0.07, 14, 10),
    new THREE.MeshBasicMaterial({
      color: 0xffffff,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    }),
  );
  centre.renderOrder = 1000;
  centre.frustumCulled = false;
  marker.add(centre);

  for (const { label, direction, colour } of axes) {
    const lineGeometry = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(),
      direction.clone().multiplyScalar(0.82),
    ]);
    const line = new THREE.Line(
      lineGeometry,
      new THREE.LineBasicMaterial({
        color: colour,
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    line.renderOrder = 1000;
    line.frustumCulled = false;
    marker.add(line);

    const cone = new THREE.Mesh(
      new THREE.ConeGeometry(0.075, 0.22, 12),
      new THREE.MeshBasicMaterial({
        color: colour,
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    cone.position.copy(direction).multiplyScalar(0.89);
    cone.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), direction);
    cone.renderOrder = 1000;
    cone.frustumCulled = false;
    marker.add(cone);

    const axisLabel = createOriginAxisLabel(label, colour);
    axisLabel.position.copy(direction).multiplyScalar(1.18);
    marker.add(axisLabel);
  }

  marker.visible = false;
  return marker;
}

/**
 * Sampled points tracing the arc between an angle measurement's two rays,
 * as consecutive pairs ready for `LineSegments`. Empty when either ray has
 * zero length — nothing meaningful to draw.
 *
 * The two rays need not be coplanar with any convenient axis, so the sweep
 * from one to the other is a quaternion slerp between their unit vectors
 * rather than a 2D angle interpolation — that generalises to any relative
 * orientation for free.
 */
function angleArcPositions(measurement: AngleMeasurement, segments = 24): number[] {
  const vertex = new THREE.Vector3(...measurement.vertex);
  const from = new THREE.Vector3(...measurement.a).sub(vertex);
  const to = new THREE.Vector3(...measurement.c).sub(vertex);
  if (from.lengthSq() === 0 || to.lengthSq() === 0) return [];

  const radius = Math.min(from.length(), to.length()) * 0.3;
  const fromUnit = from.clone().normalize();
  const toUnit = to.clone().normalize();
  const sweep = new THREE.Quaternion().setFromUnitVectors(fromUnit, toUnit);
  const identity = new THREE.Quaternion();

  const positions: number[] = [];
  let previous: THREE.Vector3 | null = null;
  for (let i = 0; i <= segments; i += 1) {
    const step = identity.clone().slerp(sweep, i / segments);
    const point = fromUnit.clone().applyQuaternion(step).multiplyScalar(radius).add(vertex);
    if (previous) positions.push(previous.x, previous.y, previous.z, point.x, point.y, point.z);
    previous = point;
  }
  return positions;
}

/** The 12 edges of the axis-aligned box between two opposite corners, as consecutive pairs for `LineSegments`. */
function boxEdgePositions(corner1: Vec3, corner2: Vec3): number[] {
  const min: Vec3 = [
    Math.min(corner1[0], corner2[0]),
    Math.min(corner1[1], corner2[1]),
    Math.min(corner1[2], corner2[2]),
  ];
  const max: Vec3 = [
    Math.max(corner1[0], corner2[0]),
    Math.max(corner1[1], corner2[1]),
    Math.max(corner1[2], corner2[2]),
  ];

  const corners: Vec3[] = [
    [min[0], min[1], min[2]],
    [max[0], min[1], min[2]],
    [max[0], max[1], min[2]],
    [min[0], max[1], min[2]],
    [min[0], min[1], max[2]],
    [max[0], min[1], max[2]],
    [max[0], max[1], max[2]],
    [min[0], max[1], max[2]],
  ];
  const edges: Array<[number, number]> = [
    [0, 1],
    [1, 2],
    [2, 3],
    [3, 0], // bottom
    [4, 5],
    [5, 6],
    [6, 7],
    [7, 4], // top
    [0, 4],
    [1, 5],
    [2, 6],
    [3, 7], // verticals
  ];

  const positions: number[] = [];
  for (const [i, j] of edges) positions.push(...corners[i], ...corners[j]);
  return positions;
}

export type WebGpuSupport = {
  available: boolean;
  /**
   * Why, as a code rather than a rendered string — this module is not a
   * component and cannot call `useTranslations`. The caller (`ViewerCanvas`)
   * maps this to `viewer.canvas.webgpu.*` for the toast the user sees.
   */
  reason: "noWebGpu" | "available" | "noAdapter" | "probeFailed";
};

/**
 * Whether this browser exposes WebGPU. Reported to the user; never used to gate
 * rendering.
 */
export async function detectWebGpu(): Promise<WebGpuSupport> {
  const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } })
    .gpu;
  if (!gpu) {
    return { available: false, reason: "noWebGpu" };
  }
  try {
    const adapter = await gpu.requestAdapter();
    return adapter
      ? { available: true, reason: "available" }
      : { available: false, reason: "noAdapter" };
  } catch {
    return { available: false, reason: "probeFailed" };
  }
}

/** A batch's layers with no realistic texture: its own texture where it has one. */
function resetSurfaceLayers(batch: Batch) {
  batch.baseSurfaceLayers.fill(batch.ownTexture ? OWN_TEXTURE_LAYER : 0);
}

/**
 * A reference to something on the network (`http:`, `https:`, `ftp:`, `data:`…),
 * as opposed to a file: a relative name, an absolute path (`C:\…`, `/…`) or a
 * `file:` URI, each looked up by its file name among the `.ifczip`'s images.
 */
function isNetworkReference(url: string): boolean {
  const scheme = /^([a-z][a-z0-9+.-]+):/i.exec(url)?.[1]?.toLowerCase();
  // One letter is a Windows drive, not a scheme.
  return scheme !== undefined && scheme !== "file";
}

type Batch = {
  mesh: THREE.Mesh;
  geometry: THREE.BufferGeometry;
  /** Per-vertex express ids, for picking and per-entity updates. */
  entityIds: Uint32Array;
  /** Every triangle, as originally built. The live index is a subset of this. */
  allIndices: Uint32Array;
  /** Base colour per vertex, so selection can be undone without a rebuild. */
  baseColours: Float32Array;
  /**
   * Realistic-materials layer per vertex (0 none, else layer + 1), before
   * anything paints over it: a lens, highlight or selection colour shows as
   * that colour, not as a texture, so `repaintColours` clears it there.
   */
  baseSurfaceLayers: Float32Array;
  /** Translucent batches (glass) are never textured by realistic materials. */
  transparent: boolean;
  /** Drawn with the model's own texture: realistic materials leaves it alone. */
  ownTexture: boolean;
  /** Filled IFC material owned by this batch. */
  fillMaterial: THREE.MeshStandardMaterial;
  /**
   * One byte per triangle of `allIndices`, 1 when the envelope saw it from
   * outside (`computeEnvelope`). While `envelopeOnly`, the live index keeps
   * only those.
   */
  envelopeMask?: Uint8Array;
  /**
   * Made by `computeEnvelope` to fill in for triangles only a sliver of which
   * is seen from outside: drawn only while `envelopeOnly`, and not the
   * element's real geometry, so volumes and measurements leave it out.
   * Always after the model's own batches.
   */
  envelopePatch?: boolean;
  /**
   * The batch's translucent elements — a lens's ghosted and see-through ones —
   * drawn again from the same vertex buffers with their own index and a
   * translucent material. Made the first time one is needed. A batch is drawn
   * with one material, opaque or not, so vertex alpha alone cannot do this.
   */
  ghost?: THREE.Mesh;
};

type ModelScene = {
  modelId: string;
  group: THREE.Group;
  /** IFC (0,0,0), expressed in this model's RTC-shifted render frame. */
  originMarker: THREE.Group;
  /** Pin at the `IfcSite` latitude/longitude, once one is set. */
  siteMarker?: THREE.Group;
  batches: Batch[];
  /** expressId → the vertex ranges holding it, for colour updates. */
  ranges: Map<number, Array<VertexSpan & { batch: number }>>;
  /** The model's own textures, one per image, disposed with it. */
  textures: THREE.Texture[];
  /** Elements with an own texture on any of their parts: realistic materials leaves them alone. */
  ownTextured: Set<number>;
  /** `IfcAnnotation` curves and labels (`annotation-layer.ts`), when the model has any. */
  annotations?: AnnotationLayer;
  /** `IfcGrid` axes and tag bubbles (`grid-layer.ts`), when the model has any. */
  grids?: GridLayer;
  /** The last `setEntityVisibility`, so the envelope can rebuild the index with it. */
  visibility?: {
    isVisible: (expressId: number) => boolean;
    isTranslucent?: (expressId: number) => boolean;
  };
};

/** What `computeEnvelope` found. */
export type EnvelopeResult = {
  /** The model's own triangles kept whole, of those drawn when it ran. */
  triangles: number;
  totalTriangles: number;
  /** Triangles too little of which was seen, replaced by patches. */
  replacedTriangles: number;
  /** The patches' own triangles. */
  patchTriangles: number;
  /** Triangles in the whole envelope before and after coplanar neighbours were merged. */
  drawnBefore: number;
  drawnAfter: number;
  /** Elements with at least one triangle seen from outside. */
  elements: Array<{ modelId: string; expressId: number }>;
};

/** What became of a model's own textures (`setModelGeometry`). */
export type OwnTextureReport = {
  /** Distinct images drawn. */
  shown: number;
  /** References to a network URL (`http:`, `https:`…): never fetched. */
  remote: string[];
  /** References to a file that is not among the model's images (a plain `.ifc`, or not in its `.ifczip`). */
  missing: string[];
};

export type PickResult = { modelId: string; expressId: number } | null;

/** A pick that also reports where on the surface the ray landed. */
export type PointPick = {
  /**
   * Absent when the point landed on the context model: it has no elements —
   * see `setContextGeometry` — so there is no expressId to report, only a
   * point. Measurements don't care which; they store raw points, never a
   * model/expressId pair (`lib/viewer/store.ts`).
   */
  modelId?: string;
  expressId?: number;
  /** World point in render space, snapped to an enabled target when close. */
  point: Vec3;
  /** Which kind of target it snapped to — null when the raw hit was kept. */
  snapType: SnapTargetType | null;
};

/** Where a world point lands on screen, for HTML overlays. */
export type ScreenPoint = { x: number; y: number; visible: boolean };

type ViewerCamera = THREE.PerspectiveCamera | THREE.OrthographicCamera;

/** See `ViewerRenderer.getPathTraceSources`. Colours are linear RGB. */
export type PathTraceSources = {
  camera: ViewerCamera;
  controls: OrbitControls<THREE.Camera>;
  batches: Array<{
    mesh: THREE.Mesh;
    /** Drawn see-through (glass); its opacity is the colours' alpha. */
    transparent: boolean;
    /** The model's own texture, once decoded. */
    map: THREE.Texture | null;
  }>;
  /**
   * Realistic materials, as the shader draws them: which layer each vertex
   * draws is the batch's `aSurfaceLayer` (0 none, layer + 1, −1 its own texture).
   */
  surfaces: {
    on: boolean;
    /** Colour, sRGB, one layer each; replaced (a new object) whenever the layers change. */
    maps: THREE.DataArrayTexture;
    /** Relief: normal x, y, roughness, occlusion, linear. */
    detail: THREE.DataArrayTexture;
    /** Metres one tile covers, per layer. */
    scale: readonly THREE.Vector2[];
    /** Mean colour, linear RGB, per layer. */
    mean: readonly THREE.Vector3[];
    /** How far a texture's hue is pulled to the element's colour (`SURFACE_COLOUR_PULL`). */
    pull: number;
  };
  /** `direction` points towards the sun; `strength` is 0 once it has set. */
  sun: { direction: Vec3; colour: [number, number, number]; strength: number };
  sky: [number, number, number];
  ground: [number, number, number];
  skyStrength: number;
  background: string;
  /** Whether section planes cut the raster view (the trace does not). */
  sectioned: boolean;
};

export type ViewerCameraState = {
  position: Vec3;
  target: Vec3;
  projection?: CameraProjection;
  fov?: number;
  /** Visible vertical span in world units for an orthographic camera. */
  viewHeight?: number;
};

export type SectionGizmoUpdate = {
  id: string;
  patch: Pick<SectionPlane, "position"> & Partial<Pick<SectionPlane, "rotation">>;
};

type SectionGizmoDrag = {
  id: string;
  kind: "translate" | "rotate";
  plane: SectionPlane;
  bounds: { min: Vec3; max: Vec3 } | null;
  centre: THREE.Vector3;
  pointerStart: THREE.Vector2;
  screenDirection: THREE.Vector2;
  worldPerPixel: number;
  ringAngleStart: number | null;
};

// ---------------------------------------------------------------------------
// Section cap fill
// ---------------------------------------------------------------------------
//
// A clipping plane alone leaves an open cut — the far side of whatever it
// sliced through is simply gone. The cap fills that opening with exactly the
// cross-section of solid geometry the plane intersects, and outlines it.
//
// The region is computed on the CPU (`section-cut.ts`): every triangle is
// sliced against the plane, the segments are chained into closed loops per
// element, and the loops are triangulated. A GPU parity test (stencil
// even-odd over everything behind the plane) was tried first and abandoned:
// it counts every surface a view ray crosses, so an open sheet such as a
// window pane — crossed once — reads as "inside" and hatched empty air in
// front of every opening. Slicing only produces geometry where triangles
// really meet the plane, so sheets yield lines and never areas.
//
// The fill and borders are ordinary scene objects drawn in the normal pass,
// sequenced by `renderOrder` (fill 900, borders 901, gizmo 995+).

/**
 * The visible fill, laid over the triangulated cut regions. `onBeforeCompile` injects the hatch pattern rather than
 * this being a hand-written `ShaderMaterial`, so it keeps `MeshBasicMaterial`'s
 * clipping-plane and log-depth support for free.
 *
 * One instance per enabled plane (`rebuildSectionCaps`), not a single shared
 * one: each needs its own `clippingPlanes` (every *other* enabled plane), and
 * `Material.clone()` does not carry over `onBeforeCompile` /
 * `customProgramCacheKey` — they are plain instance properties outside the
 * fixed set `Material.copy()` knows about, so a clone would silently fall
 * back to a flat, pattern-less fill.
 */
/**
 * How far the sun's shadow camera reaches past the models, in metres, toward
 * the sun (for neighbours that shade them) and away from it (for the ground,
 * terrain and city their shadows fall on). A 50 m building's shadow at 5°
 * above the horizon is about 570 m long.
 */
const SHADOW_REACH = 1500;
/**
 * How far from the models the shadow camera spreads sideways to take in the
 * context model, so its buildings shade the ground, each other and the model:
 * 500 m across on a 4096 map is 12 cm a texel. Context beyond casts no shadow.
 */
const CONTEXT_SHADOW_RADIUS = 250;
/** The shadow camera's depth bias, as a share of the models' radius: the old fixed bias at its old depth range. */
const SHADOW_BIAS_PER_RADIUS = 0.0015;
/** How dark a shadow lands on what is drawn unlit (the globe, map images): black at this opacity, times the rig's strength. */
const SHADOW_CATCHER_OPACITY = 0.55;
/**
 * Make a `ShadowMaterial` read one light's shadow map rather than all of them
 * multiplied. There are two: the sun's (index 0), which the globe's surface
 * casts into, and, while the globe casts, the catcher's sun's (the last),
 * which it does not (`catcherSun`). Three orders the shadow-casting
 * directional lights as they are in the scene, and the sun is added first.
 */
function shadowFromOneLight(material: THREE.ShadowMaterial, light: "sun" | "catcherSun") {
  const index = light === "sun" ? "0" : "( NUM_DIR_LIGHT_SHADOWS - 1 )";
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <shadowmask_pars_fragment>",
      /* glsl */ `
float getShadowMask() {
  float shadow = 1.0;
  #if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0
  DirectionalLightShadow directionalLight = directionalLightShadows[ ${index} ];
  shadow = receiveShadow ? getShadow( directionalShadowMap[ ${index} ], directionalLight.shadowMapSize, directionalLight.shadowIntensity, directionalLight.shadowBias, directionalLight.shadowRadius, vDirectionalShadowCoord[ ${index} ] ) : 1.0;
  #endif
  return shadow;
}
`,
    );
  };
  material.customProgramCacheKey = () => `shadow-from-${light}`;
}

/**
 * A surface that paints only the shadow falling on it: transparent where lit,
 * black at `SHADOW_CATCHER_OPACITY` where in shadow. What lets the model's
 * shadow land on things drawn unlit or on another canvas.
 *
 * `standIn`: it stands in for the globe, which Cesium draws on its own canvas.
 * Drawn in the opaque pass before everything (so the coarser depth occluder
 * cannot hide it) and writing depth, with the blending a transparent material
 * would have, so a shadow over the globe darkens it through the canvas's alpha.
 * Otherwise an overlay on a surface drawn in this scene, just in front of it.
 */
function createShadowCatcherMaterial(clippingPlanes: THREE.Plane[], standIn: boolean): THREE.ShadowMaterial {
  const material = new THREE.ShadowMaterial({
    opacity: SHADOW_CATCHER_OPACITY,
    side: THREE.DoubleSide,
    clippingPlanes,
  });
  // Over the globe, only the shadows Cesium cannot draw: the models' and the
  // context's. The globe's own on itself are Cesium's, and painted here too
  // they would be twice as dark (and cut off at the catcher's edge).
  shadowFromOneLight(material, standIn ? "catcherSun" : "sun");
  if (standIn) {
    material.transparent = false;
    material.blending = THREE.CustomBlending;
    material.blendEquation = THREE.AddEquation;
    material.blendSrc = THREE.SrcAlphaFactor;
    material.blendDst = THREE.OneMinusSrcAlphaFactor;
    material.blendSrcAlpha = THREE.OneFactor;
    material.blendDstAlpha = THREE.OneMinusSrcAlphaFactor;
    material.depthWrite = true;
  } else {
    material.depthWrite = false;
    material.polygonOffset = true;
    material.polygonOffsetFactor = -1;
    material.polygonOffsetUnits = -1;
  }
  return material;
}

function createCapFillMaterial(getStyle: () => SectionCapStyle): THREE.MeshBasicMaterial {
  const material = new THREE.MeshBasicMaterial({
    color: getStyle().fillColour,
    side: THREE.DoubleSide,
    depthTest: true,
    // Off so the fill never z-fights the borders drawn on the same plane.
    depthWrite: false,
  });

  material.onBeforeCompile = (shader) => {
    const style = getStyle();
    shader.uniforms.uPattern = { value: HATCH_PATTERNS.indexOf(style.pattern) };
    shader.uniforms.uLineColor = { value: new THREE.Color(style.hatchColour) };
    shader.uniforms.uSpacing = { value: style.hatchSpacing };
    shader.uniforms.uLineWidth = { value: style.hatchWidth };

    shader.vertexShader = `varying vec2 vCapUv;\n${shader.vertexShader}`.replace(
      "#include <begin_vertex>",
      "#include <begin_vertex>\nvCapUv = position.xy;",
    );

    // Pattern ids, kept in sync with `HATCH_PATTERNS` in section-cap.ts:
    // 0 solid, 1 diagonal, 2 crossHatch, 3 horizontal, 4 vertical.
    shader.fragmentShader = `
      varying vec2 vCapUv;
      uniform int uPattern;
      uniform vec3 uLineColor;
      uniform float uSpacing;
      uniform float uLineWidth;
      ${shader.fragmentShader}
    `.replace(
      "#include <opaque_fragment>",
      `#include <opaque_fragment>
      if ( uPattern != 0 ) {
        float hatch = 0.0;
        if ( uPattern == 1 ) {
          hatch = step( mod( vCapUv.x + vCapUv.y, uSpacing ), uLineWidth );
        } else if ( uPattern == 2 ) {
          float a = step( mod( vCapUv.x + vCapUv.y, uSpacing ), uLineWidth );
          float b = step( mod( vCapUv.x - vCapUv.y, uSpacing ), uLineWidth );
          hatch = max( a, b );
        } else if ( uPattern == 3 ) {
          hatch = step( mod( vCapUv.y, uSpacing ), uLineWidth );
        } else if ( uPattern == 4 ) {
          hatch = step( mod( vCapUv.x, uSpacing ), uLineWidth );
        }
        gl_FragColor.rgb = mix( gl_FragColor.rgb, uLineColor, hatch );
      }`,
    );

    material.userData.shader = shader;
  };
  // Without this, three.js's program cache can key purely on structural
  // parameters (side, fog, defines, …) and hand this material a GPU program
  // already compiled for some unrelated plain `MeshBasicMaterial` elsewhere
  // in the scene — silently skipping the `onBeforeCompile` source above
  // entirely. The fill then renders, flat and pattern-less, with no error:
  // nothing is wrong with the injected GLSL, it just never reaches the GPU.
  material.customProgramCacheKey = () => "section-cap-fill";

  return material;
}

export class ViewerRenderer {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: ViewerCamera;
  private controls: OrbitControls<THREE.Camera>;
  private orbitPivot: OrbitPivot;
  private raycaster = new THREE.Raycaster();
  private models = new Map<string, ModelScene>();
  /** Draw only the envelope's triangles, where one has been computed. */
  private envelopeOnly = false;
  private resizeObserver: ResizeObserver;
  private frame = 0;
  private disposed = false;
  /** The movement keys held now (`fly-keys.ts`), and when the last step was taken. */
  private flyKeys = new Set<FlyKey>();
  private flyFast = false;
  private flyLast: number | null = null;
  private flyEnabled = true;
  private clipPlanes: THREE.Plane[] = [];
  /** Shared by every model material — see `applyIfcLiteMaterialFinish`. */
  private edgeUniforms: EdgeUniforms = {
    uEdgeWidth: { value: DEFAULT_EDGE_WIDTH },
    uEdgeColour: { value: new THREE.Color(DEFAULT_EDGE_COLOUR) },
  };
  /** Shared by every model material — see `SurfaceUniforms`. */
  private surfaceUniforms: SurfaceUniforms = {
    uSurfaceMaps: { value: emptySurfaceMaps() },
    uSurfaceDetail: { value: emptySurfaceDetail() },
    uSurfaceScale: { value: Array.from({ length: MAX_SURFACE_LAYERS }, () => new THREE.Vector2(1, 1)) },
    uSurfaceMean: { value: Array.from({ length: MAX_SURFACE_LAYERS }, () => new THREE.Vector3(0.5, 0.5, 0.5)) },
    uSurfaceOn: { value: 0 },
  };
  private sectionGizmoGroup = new THREE.Group();
  private sectionGizmoTargets: THREE.Mesh[] = [];
  private sectionPlaneState = new Map<string, SectionPlane>();
  private sectionBounds: { min: Vec3; max: Vec3 } | null = null;
  private sectionGizmoDrag: SectionGizmoDrag | null = null;
  private sectionCapStyle: SectionCapStyle = DEFAULT_SECTION_CAP_STYLE;
  private sectionCapGroup = new THREE.Group();
  /** One fill mesh per enabled plane, each with its own material (see
   *  `createCapFillMaterial`), shaped to that plane's cut regions. */
  private sectionCaps: THREE.Mesh[] = [];
  /** Outlines of the same regions, one per plane. */
  private sectionCapBorders: LineSegments2[] = [];
  /** The cut regions are stale — rebuilt at the next frame, see `flushSectionCaps`. */
  private sectionCapsDirty = false;
  private lastCapBuildMs = 0;
  private lastCapBuildAt = 0;
  private sectionCapPlanes: SectionPlane[] = [];
  private measurementGroup = new THREE.Group();
  /** Angle measurements: the two rays plus an arc, per measurement — rebuilt on every change, same as `measurementGroup`. */
  private angleGroup = new THREE.Group();
  /** Area measurements: outline plus a translucent fan-triangulated fill. */
  private areaGroup = new THREE.Group();
  /** Volume measurements: a wireframe box per `"box"`-kind entry — an `"element"`-kind entry is shown via ordinary selection instead (see `getElementVolume`). */
  private volumeGroup = new THREE.Group();
  /**
   * Where the measurement tool's next click would land, if snapped — one
   * marker per `SnapTargetType`, shaped differently (square/triangle/chevrons)
   * so the type is visible, not just the position. At most one is ever
   * visible at a time; `setSnapPreview` hides the rest. Not part of
   * `measurementGroup`: these move on every pointer move, so each is a
   * transform update rather than a rebuilt `BufferGeometry` —
   * `measurementGroup` is disposed and recreated on every change, which is
   * fine for a list that changes on click, not on hover.
   */
  private snapPreviewMarkers: Record<SnapTargetType, THREE.Points>;
  private contextMesh: THREE.Mesh | null = null;
  private contextTexture: THREE.Texture | null = null;
  private contextFeatureRanges: ContextFeatureRange[] = [];
  private contextFeatures: ContextFeature[] = [];
  private contextSourceColours: Float32Array | null = null;
  private contextAppearance: ContextAppearance = DEFAULT_CONTEXT_APPEARANCE;
  private contextAppliedLayer: ContextAppearance["layer"];
  private contextAppliedColouring: ContextAppearance["colouring"] | undefined;
  private contextEdgeUniforms: EdgeUniforms = {
    uEdgeWidth: { value: DEFAULT_EDGE_WIDTH },
    uEdgeColour: { value: new THREE.Color(DEFAULT_EDGE_COLOUR) },
  };
  private contextBaseColours: Float32Array | null = null;
  private selectedContextFeature: number | null = null;
  /** Scanned point clouds, by id. Not models — see `addPointCloud`. */
  private pointClouds = new Map<string, THREE.Points>();
  /** Edge shading for the clouds (eye-dome lighting) — see `point-edl.ts`. On by default. */
  private pointEdl = new PointCloudEdl();
  private pointEdlEnabled = true;
  /** Grids for picking a cloud's points, built the first time each is picked — see `point-pick.ts`. */
  private pointIndexes = new Map<string, PointIndex>();
  private globe: Globe | null = null;
  private depthProxy: THREE.Mesh | null = null;
  /** A finer copy of the globe's surface round the models that the sun's shadows fall on; see `setGlobeShadowCatcher`. */
  private globeShadowCatcher: THREE.Mesh | null = null;
  private globeOrigin: WgsPoint | null = null;
  /** Grid convergence at `globeOrigin`, radians — see `lib/georef/transform.ts`. */
  private globeNorthCorrection = 0;
  private backgroundColour = "#1a1b26";
  /** Annotation and grid lines, CSS pixels (Display settings). */
  private annotationLineWidth = DEFAULT_ANNOTATION_LINE_WIDTH;
  /** Far plane for the model alone, restored when the globe is switched off. */
  private modelFar = 10_000;
  /**
   * Near plane fitted to the whole model: the furthest the near plane goes.
   * Zooming in brings it closer (`followZoom`).
   */
  private modelNear = 0.1;
  private perspectiveFov = 60;
  private originsVisible = false;
  /** The lights; `applyLighting` sets them from the light conditions below. */
  private hemisphereLight = new THREE.HemisphereLight();
  private ambientLight = new THREE.AmbientLight();
  private sun = new THREE.DirectionalLight();
  /**
   * The sun again, of no strength, for the globe's shadow catcher alone: its
   * shadow map is the sun's without the globe's casters, so the catcher paints
   * the models' and the context's shadows on Cesium's terrain and 3D Tiles but
   * not the globe's own, which Cesium draws. Casts only while they do.
   */
  private catcherSun = new THREE.DirectionalLight(0xffffff, 0);
  private counterSun = new THREE.DirectionalLight();
  private fillLight = new THREE.DirectionalLight();
  private counterFillLight = new THREE.DirectionalLight();
  private rimLight = new THREE.DirectionalLight();
  private lightIntensityScale = 1;
  private lighting: LightingOptions = {
    preset: DEFAULT_LIGHT_PRESET,
    sunAzimuth: DEFAULT_SUN_AZIMUTH,
    sunElevation: LIGHT_RIGS[DEFAULT_LIGHT_PRESET].elevation,
    shadows: false,
  };
  /** Toward the sun, unit length. */
  private sunDir = new THREE.Vector3();
  private shadowBox = new THREE.Box3();
  /** The globe's surface casting into the sun's shadow map; see `refreshGlobeCasters`. */
  private globeCasters: THREE.Mesh[] = [];
  private globeCasterKey = "";
  /** What the shadow map was last drawn from, and this frame's; see `updateShadows`. */
  private shadowState: number[] = [];
  private shadowStateNow: number[] = [];
  private shadowIds = new WeakMap<object, number>();
  private nextShadowId = 1;
  private projectionListeners = new Set<(projection: CameraProjection) => void>();
  private cameraRotationListeners = new Set<
    (rotation: { azimuth: number; elevation: number }) => void
  >();

  constructor(private canvas: HTMLCanvasElement) {
    installIfcLiteToneMapping();
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      // Needed for the BCF snapshot in Phase 6: without it the drawing buffer
      // is cleared before toDataURL can read it.
      preserveDrawingBuffer: true,
      // Transparent, so a Cesium globe drawn on the canvas behind shows through
      // wherever there is no geometry. `setBackgroundColor` still paints an
      // opaque backdrop when there is no globe, so BCF snapshots keep their sky
      // rather than a transparent hole.
      alpha: true,
      // A building is millimetres-to-metres; a 3D tile set is planet-scale, and
      // its root bounding volume sits ~6 371 km from our origin. Both have to be
      // in the same frustum, and a linear depth buffer across that range leaves
      // the model z-fighting with itself. This is a constructor-only option, so
      // it is on always rather than switched when tiles are enabled.
      logarithmicDepthBuffer: true,
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.localClippingEnabled = true;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.CustomToneMapping;
    this.renderer.toneMappingExposure = 0.75;

    this.camera = new THREE.PerspectiveCamera(60, 1, 0.1, 10_000);
    this.camera.position.set(20, 20, 20);

    this.controls = new OrbitControls<THREE.Camera>(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.1;
    // Correct the orbit before other camera listeners read its final pose.
    this.orbitPivot = new OrbitPivot(this.controls);
    this.controls.addEventListener("change", this.notifyCameraRotation);
    // Ahead of OrbitControls' own wheel zoom, which dollies towards the middle
    // of the screen (`zoomAtCursor`). On the window in the capture phase, so it
    // runs first whatever order the browser calls a target's listeners in.
    window.addEventListener("wheel", this.onWheel, { capture: true, passive: false });
    window.addEventListener("keydown", this.onFlyKeyDown);
    window.addEventListener("keyup", this.onFlyKeyUp);
    // A key released in another window never arrives here: stop rather than
    // fly on for ever.
    window.addEventListener("blur", this.stopFlying);
    document.addEventListener("visibilitychange", this.stopFlying);

    // The lights. Their colours, strengths and the sun's direction come from
    // the light conditions (`lighting.ts`), applied by `applyLighting`.
    this.scene.add(this.hemisphereLight, this.ambientLight, this.sun, this.sun.target, this.counterSun);
    this.scene.add(this.fillLight, this.counterFillLight, this.rimLight);
    this.fillLight.position.set(-0.5, 0.3, -0.3).normalize();
    this.counterFillLight.position.set(0.5, -0.3, 0.3).normalize();
    this.rimLight.position.set(0, 0.2, -1).normalize();
    // Shadows are the sun's alone, and only while they are switched on: with
    // no light casting one, three draws no shadow map at all.
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.shadowMap.autoUpdate = false;
    const shadowSize = Math.min(4096, this.renderer.capabilities.maxTextureSize);
    this.sun.shadow.mapSize.set(shadowSize, shadowSize);
    // In depth units, so it scales with the shadow camera's range (the model's
    // size). No normal bias: IFC normals often point the wrong way, and a bias
    // along one would push the surface into its own shadow.
    this.sun.shadow.bias = -0.0005;
    this.sun.shadow.normalBias = 0;
    // After the sun, so its shadow map is the last (`shadowFromOneLight`).
    this.catcherSun.target = this.sun.target;
    this.catcherSun.shadow.mapSize.set(shadowSize, shadowSize);
    this.catcherSun.shadow.normalBias = 0;
    this.catcherSun.visible = false;
    this.scene.add(this.catcherSun);
    this.applyLighting();

    this.measurementGroup.renderOrder = 999;
    this.scene.add(this.measurementGroup);
    this.angleGroup.renderOrder = 999;
    this.scene.add(this.angleGroup);
    this.areaGroup.renderOrder = 999;
    this.scene.add(this.areaGroup);
    this.volumeGroup.renderOrder = 999;
    this.scene.add(this.volumeGroup);
    this.scene.add(this.sectionGizmoGroup);
    this.scene.add(this.sectionCapGroup);
    this.scene.add(this.pointEdl.quad);

    this.snapPreviewMarkers = {
      corner: this.createSnapPreviewMarker("square"),
      edgeMidpoint: this.createSnapPreviewMarker("triangle"),
      edge: this.createSnapPreviewMarker("chevrons"),
    };

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas);
    this.resize();
    this.animate();
  }

  /** A hidden, screen-constant-size point sprite textured with one snap marker shape. */
  private createSnapPreviewMarker(shape: SnapMarkerShape): THREE.Points {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0], 3));

    const marker = new THREE.Points(
      geometry,
      new THREE.PointsMaterial({
        map: createSnapMarkerTexture(shape),
        size: 20,
        sizeAttenuation: false,
        depthTest: false,
        transparent: true,
      }),
    );
    marker.visible = false;
    marker.renderOrder = 999;
    this.scene.add(marker);
    return marker;
  }

  private resize() {
    const { clientWidth, clientHeight } = this.canvas;
    if (clientWidth === 0 || clientHeight === 0) return;
    this.renderer.setSize(clientWidth, clientHeight, false);
    this.updateCapBorderResolution();
    const aspect = clientWidth / clientHeight;
    if (this.camera instanceof THREE.PerspectiveCamera) {
      this.camera.aspect = aspect;
    } else {
      const viewHeight =
        (this.camera.top - this.camera.bottom) / this.camera.zoom;
      const planes = orthographicPlanes(viewHeight, aspect);
      this.camera.left = planes.left;
      this.camera.right = planes.right;
      this.camera.top = planes.top;
      this.camera.bottom = planes.bottom;
      this.camera.zoom = 1;
    }
    this.camera.updateProjectionMatrix();
  }

  private animate = () => {
    if (this.disposed) return;
    this.frame = requestAnimationFrame(this.animate);
    this.flyFrame();
    this.orbitPivot.update();
    this.updateOriginMarkerScales();
    this.updateSectionGizmoScales();
    this.flushSectionCaps();
    this.updatePanorama();
    // Before the draw: the tile set streams from where the camera is now, and
    // updating after would render a frame behind the camera every frame.
    if (this.globe && this.globeOrigin) {
      // Before the draw, so the globe is rendered for the camera this frame
      // rather than the previous one — a frame of lag reads as the world
      // sliding against the model whenever the camera moves.
      this.globe.sync(this.camera, this.globeOrigin, this.globeNorthCorrection);
    }

    this.renderFrame();
  };

  /**
   * One frame of the scene. With edge shading on, the visible clouds move to
   * their own layer so the main pass skips them, are drawn offscreen, and come
   * back through the EDL quad — see `point-edl.ts`. Snapshots go through here
   * too, so a BCF image shows the clouds as the viewport does.
   */
  private renderFrame() {
    this.updateShadows();
    let shaded = false;
    if (this.pointEdlEnabled) {
      for (const points of this.pointClouds.values()) shaded ||= points.visible;
    }
    for (const points of this.pointClouds.values()) {
      points.layers.set(shaded ? POINT_CLOUD_EDL_LAYER : 0);
    }
    this.pointEdl.quad.visible = shaded;
    if (shaded) this.pointEdl.render(this.renderer, this.scene, this.camera);
    this.renderer.render(this.scene, this.camera);
  }

  // -------------------------------------------------------------------------
  // Models
  // -------------------------------------------------------------------------

  /**
   * Add or replace a model's geometry.
   *
   * `tint` blends the model's list colour into every element, so a federation
   * reads as distinct models rather than one undifferentiated grey mass. At 0
   * the authored IFC colours come through unchanged.
   */
  setModelGeometry(
    modelId: string,
    meshes: MeshView[],
    options: {
      tint?: THREE.ColorRepresentation;
      tintAmount?: number;
      originShift?: Vec3;
      /** The images in the model's `.ifczip`, by `imageKey`, for its `IfcImageTexture`s. */
      images?: ReadonlyMap<string, Uint8Array>;
      /** `IfcAnnotation` curves and text, in the meshes' frame. */
      annotations?: AnnotationGeometry;
      /** `IfcGrid` axes and tags, in the meshes' frame. */
      grids?: GridGeometry;
    } = {},
  ): OwnTextureReport {
    this.removeModel(modelId);
    const own = this.ownTextures(meshes, options.images);
    meshes = own.meshes;

    const group = new THREE.Group();
    const batches: Batch[] = [];
    const ranges: ModelScene["ranges"] = new Map();

    const tint = options.tint ? new THREE.Color(options.tint) : null;
    const tintAmount = options.tintAmount ?? 0;
    const originShift = options.originShift ?? [0, 0, 0];
    const originMarker = createModelOriginMarker();
    originMarker.position.set(-originShift[0], -originShift[1], -originShift[2]);
    originMarker.visible = this.originsVisible;
    group.add(originMarker);

    planBatches(meshes).forEach((group_, batchIndex) => {
      const merged = mergeMeshes(group_, {
        tint: tint ? [tint.r, tint.g, tint.b] : undefined,
        tintAmount,
        edges: true,
      });

      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute(
        "position",
        new THREE.BufferAttribute(merged.positions, 3),
      );
      geometry.setAttribute("normal", new THREE.BufferAttribute(merged.normals, 3));
      geometry.setAttribute("color", new THREE.BufferAttribute(merged.colours, 4));
      geometry.setIndex(new THREE.BufferAttribute(merged.indices, 1));
      if (merged.edgeMask) {
        geometry.setAttribute("aEdgeMask", new THREE.BufferAttribute(merged.edgeMask, 1));
      }
      const ownTexture = merged.texture ? own.textures.get(merged.texture.key) : undefined;
      if (ownTexture && merged.uvs) geometry.setAttribute("uv", new THREE.BufferAttribute(merged.uvs, 2));
      const surfaceLayers = new Float32Array(merged.entityIds.length).fill(ownTexture ? OWN_TEXTURE_LAYER : 0);
      geometry.setAttribute("aSurfaceLayer", new THREE.BufferAttribute(surfaceLayers.slice(), 1));
      geometry.computeBoundingSphere();

      const fillMaterial = this.material(merged.transparent, ownTexture !== undefined);
      // Drawn in the element's colour until its image is decoded.
      if (ownTexture) ownTexture.then((texture) => {
        if (!texture || this.models.get(modelId)?.batches !== batches) return;
        fillMaterial.map = texture;
        fillMaterial.needsUpdate = true;
      });
      const mesh = new THREE.Mesh(geometry, fillMaterial);
      mesh.frustumCulled = true;
      // Glass lets the sun through; everything shows the shadows on it.
      mesh.castShadow = !merged.transparent;
      mesh.receiveShadow = true;

      for (const [expressId, spans] of merged.spans) {
        const existing = ranges.get(expressId) ?? [];
        for (const span of spans) existing.push({ batch: batchIndex, ...span });
        ranges.set(expressId, existing);
      }

      const batch: Batch = {
        mesh,
        geometry,
        entityIds: merged.entityIds,
        allIndices: merged.indices,
        baseColours: merged.colours.slice(),
        baseSurfaceLayers: surfaceLayers,
        transparent: merged.transparent,
        ownTexture: ownTexture !== undefined,
        fillMaterial,
      };
      batches.push(batch);
      group.add(mesh);
    });

    const annotations = options.annotations
      && (options.annotations.lines.length > 0 || options.annotations.texts.length > 0)
      ? new AnnotationLayer(options.annotations, this.clipPlanes, isDark(this.backgroundColour), this.annotationLineWidth)
      : undefined;
    if (annotations) group.add(annotations.object);
    const grids = options.grids && options.grids.lines.length > 0
      ? new GridLayer(options.grids, this.clipPlanes, isDark(this.backgroundColour), this.annotationLineWidth)
      : undefined;
    if (grids) group.add(grids.object);

    this.scene.add(group);
    this.markSectionCapsDirty();
    const ownTextured = new Set<number>();
    for (const mesh of meshes) if (meshTextureKey(mesh) !== null) ownTextured.add(mesh.expressId);
    this.models.set(modelId, {
      modelId,
      group,
      originMarker,
      batches,
      ranges,
      textures: own.created,
      ownTextured,
      annotations,
      grids,
    });
    this.publishAnnotationCounts();
    if (annotations || grids) this.repaintColours();
    return own.report;
  }

  /**
   * The model's own textures, one GPU texture per image. Embedded pixels are
   * ready at once; an image from the `.ifczip` is decoded first. A reference
   * that cannot be honoured — a URL, or a file not in the archive — drops the
   * texture from its meshes, which keep their colour: a URL in the model is
   * never fetched (AGENTS.md §1).
   */
  private ownTextures(
    meshes: MeshView[],
    images: ReadonlyMap<string, Uint8Array> | undefined,
  ): {
    meshes: MeshView[];
    textures: Map<string, Promise<THREE.Texture | null>>;
    created: THREE.Texture[];
    report: OwnTextureReport;
  } {
    const textures = new Map<string, Promise<THREE.Texture | null>>();
    const created: THREE.Texture[] = [];
    const report: OwnTextureReport = { shown: 0, remote: [], missing: [] };
    const refused = new Set<string>();
    const anisotropy = this.renderer.capabilities.getMaxAnisotropy();
    const finish = (texture: THREE.Texture, view: NonNullable<MeshView["texture"]>) => {
      // As the model's colours are taken: the values as they are (see the shader).
      texture.colorSpace = THREE.NoColorSpace;
      texture.flipY = false;
      texture.wrapS = view.repeatS ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
      texture.wrapT = view.repeatT ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
      texture.magFilter = THREE.LinearFilter;
      texture.minFilter = THREE.LinearMipmapLinearFilter;
      texture.generateMipmaps = true;
      texture.anisotropy = anisotropy;
      texture.needsUpdate = true;
      created.push(texture);
      return texture;
    };

    for (const mesh of meshes) {
      const view = mesh.texture;
      const key = meshTextureKey(mesh);
      if (!view || key === null || textures.has(key) || refused.has(key)) continue;
      if (view.pixels) {
        const { rgba, width, height } = view.pixels;
        textures.set(key, Promise.resolve(finish(new THREE.DataTexture(rgba, width, height, THREE.RGBAFormat), view)));
        continue;
      }
      const url = view.url ?? "";
      const network = isNetworkReference(url);
      const bytes = network || url === "" ? undefined : images?.get(imageKey(url));
      if (!bytes) {
        refused.add(key);
        (network ? report.remote : report.missing).push(url);
        continue;
      }
      textures.set(
        key,
        createImageBitmap(new Blob([bytes as BlobPart]), { colorSpaceConversion: "none", premultiplyAlpha: "none" })
          .then((bitmap) => finish(new THREE.Texture(bitmap), view))
          // An image the browser cannot decode costs its texture, not the model.
          .catch(() => null),
      );
    }
    report.shown = textures.size;

    return {
      meshes: refused.size === 0 ? meshes : meshes.map((mesh) =>
        mesh.texture && refused.has(mesh.texture.key) ? { ...mesh, texture: undefined, uvs: undefined } : mesh,
      ),
      textures,
      created,
      report,
    };
  }

  /** One translucent material for every ghost: drawn after the solids, writing no depth. */
  private ghostMaterial: THREE.MeshStandardMaterial | null = null;

  private createGhost(batch: Batch, model: ModelScene): THREE.Mesh {
    // The batch's own vertex buffers, by reference: no copy of the geometry,
    // and the lens's colours (written to the shared colour attribute) show through.
    const geometry = new THREE.BufferGeometry();
    for (const name of ["position", "normal", "color"]) {
      const attribute = batch.geometry.getAttribute(name);
      if (attribute) geometry.setAttribute(name, attribute);
    }
    geometry.boundingSphere = batch.geometry.boundingSphere;
    this.ghostMaterial ??= new THREE.MeshStandardMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.16,
      depthWrite: false,
      side: THREE.DoubleSide,
      roughness: 0.9,
      metalness: 0,
      clippingPlanes: this.clipPlanes,
    });
    const ghost = new THREE.Mesh(geometry, this.ghostMaterial);
    ghost.renderOrder = 1;
    batch.ghost = ghost;
    model.group.add(ghost);
    return ghost;
  }

  private material(transparent = false, ownTexture = false): THREE.MeshStandardMaterial {
    return applyIfcLiteMaterialFinish(
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        metalness: 0,
        // IFC Lite treats ordinary building finishes as matte and authored
        // translucent geometry as smooth architectural glass.
        roughness: transparent ? 0.05 : 0.9,
        // IFC tessellation frequently carries normals whose sign disagrees with
        // the triangle winding. IFC Lite derives a stable face normal from
        // screen-space derivatives; Three's equivalent is flat shading.
        flatShading: true,
        transparent,
        depthWrite: !transparent,
        // Winding order is unreliable, so back-face culling would punch holes.
        side: THREE.DoubleSide,
        clippingPlanes: this.clipPlanes,
        // What a section cuts away casts no shadow: the sun reaches into the cut.
        clipShadows: true,
      }),
      this.edgeUniforms,
      // Realistic textures or the model's own, never both on one material.
      ownTexture ? undefined : this.surfaceUniforms,
      ownTexture,
    );
  }

  /**
   * How many models are in the scene.
   *
   * The store and the scene are separate things, and a model can be gone from
   * one while still drawn in the other — which is exactly the bug this exists
   * to make visible. Surfaced on the canvas as `data-rendered-models`.
   */
  get modelCount(): number {
    return this.models.size;
  }

  removeModel(modelId: string) {
    const model = this.models.get(modelId);
    if (!model) return;

    this.orbitPivot.set(null);
    this.scene.remove(model.group);
    for (const batch of model.batches) {
      batch.geometry.dispose();
      batch.fillMaterial.dispose();
      batch.ghost?.geometry.dispose();
    }
    for (const texture of model.textures) texture.dispose();
    model.annotations?.dispose();
    model.grids?.dispose();
    disposeObject(model.originMarker);
    if (model.siteMarker) disposeObject(model.siteMarker);
    this.models.delete(modelId);
    this.markSectionCapsDirty();
    this.publishAnnotationCounts();
  }

  /**
   * How many annotation and grid segments, labels and tags the scene holds, on the same
   * marker as `data-rendered-models`, so a test can tell "drawn" from "read".
   */
  private publishAnnotationCounts() {
    const marker = document.querySelector<HTMLElement>("[data-rendered-models]");
    if (!marker) return;
    let lines = 0;
    let labels = 0;
    let gridLines = 0;
    let gridTags = 0;
    for (const model of this.models.values()) {
      lines += model.annotations?.lineCount ?? 0;
      labels += model.annotations?.labelCount ?? 0;
      gridLines += model.grids?.lineCount ?? 0;
      gridTags += model.grids?.tagCount ?? 0;
    }
    marker.dataset.annotationLines = String(lines);
    marker.dataset.annotationLabels = String(labels);
    marker.dataset.gridLines = String(gridLines);
    marker.dataset.gridTags = String(gridTags);
  }

  /** Position a model in the federated frame. */
  setPlacement(modelId: string, offset: Vec3, rotationY = 0, scale = 1) {
    const model = this.models.get(modelId);
    if (!model) return;
    model.group.position.set(offset[0], offset[1], offset[2]);
    model.group.rotation.y = rotationY;
    model.group.scale.setScalar(scale);
    this.markSectionCapsDirty();
  }

  setModelVisible(modelId: string, visible: boolean) {
    const model = this.models.get(modelId);
    if (model) model.group.visible = visible;
    this.markSectionCapsDirty();
  }

  /** Scale every light of the current conditions, without compounding changes. */
  setLightIntensityScale(scale: number) {
    this.lightIntensityScale = scale;
    this.applyLighting();
  }

  /** Light conditions: which rig, where the sun is, and whether it casts shadows. */
  setLighting(options: Partial<LightingOptions>) {
    this.lighting = { ...this.lighting, ...options };
    this.applyLighting();
  }

  getLighting(): LightingOptions {
    return { ...this.lighting };
  }

  /**
   * What the path-traced Render (`lib/viewer/path-trace/`) traces, read on
   * every one of its frames: the model batches as drawn — their geometry by
   * reference, so hiding an element (a rebuilt index) and a lens's or the
   * selection's colours (the shared colour attribute) reach it with no copy —
   * the camera and its controls, the sun and the sky of the light conditions.
   * Ghosts, edges, overlays, point clouds, the context model and the globe are
   * left out, and section planes are only reported: a ray is not clipped.
   */
  getPathTraceSources(): PathTraceSources {
    const batches: PathTraceSources["batches"] = [];
    for (const model of this.models.values()) {
      for (const batch of model.batches) {
        batches.push({
          mesh: batch.mesh,
          transparent: batch.transparent,
          map: batch.ownTexture ? batch.fillMaterial.map : null,
        });
      }
    }
    const surface = this.surfaceUniforms;
    const surfaces: PathTraceSources["surfaces"] = {
      on: surface.uSurfaceOn.value > 0.5,
      maps: surface.uSurfaceMaps.value,
      detail: surface.uSurfaceDetail.value,
      scale: surface.uSurfaceScale.value,
      mean: surface.uSurfaceMean.value,
      pull: SURFACE_COLOUR_PULL,
    };
    const rig = LIGHT_RIGS[this.lighting.preset] ?? LIGHT_RIGS[DEFAULT_LIGHT_PRESET];
    const daylight = Math.min(1, Math.max(0, this.lighting.sunElevation / 3));
    return {
      camera: this.camera,
      controls: this.controls,
      batches,
      sun: {
        direction: this.sunDir.toArray() as Vec3,
        colour: rig.sun.colour,
        strength: rig.sun.intensity * daylight * this.lightIntensityScale,
      },
      sky: rig.sky,
      ground: rig.ground,
      skyStrength: (rig.hemisphere + rig.ambient) * this.lightIntensityScale,
      background: this.backgroundColour,
      sectioned: this.clipPlanes.length > 0,
      surfaces,
    };
  }

  private applyLighting() {
    const rig = LIGHT_RIGS[this.lighting.preset] ?? LIGHT_RIGS[DEFAULT_LIGHT_PRESET];
    // Three's Lambert BRDF divides irradiance by π while IFC Lite's shader
    // multiplies its light term directly, so π converts between the two.
    const scale = Math.PI * this.lightIntensityScale;
    this.hemisphereLight.color.setRGB(...rig.sky);
    this.hemisphereLight.groundColor.setRGB(...rig.ground);
    this.hemisphereLight.intensity = rig.hemisphere * scale;
    this.ambientLight.intensity = rig.ambient * scale;
    // From a date and time the sun can be low or down: it fades over its
    // last three degrees, and once set only the sky lights the model.
    const daylight = Math.min(1, Math.max(0, this.lighting.sunElevation / 3));
    this.sun.color.setRGB(...rig.sun.colour);
    this.sun.intensity = rig.sun.intensity * scale * daylight;
    this.counterSun.intensity = rig.counterSun * scale * daylight;
    this.fillLight.intensity = rig.fill * scale;
    this.counterFillLight.intensity = rig.counterFill * scale;
    this.rimLight.intensity = rig.rim * scale;
    // A light of no strength is still a light to every shader: hidden instead.
    for (const light of [this.sun, this.counterSun, this.fillLight, this.counterFillLight, this.rimLight]) {
      light.visible = light.intensity > 0;
    }

    this.sunDir.set(...sunDirection(this.lighting.sunAzimuth, this.lighting.sunElevation));
    this.sun.position.copy(this.sun.target.position).add(this.sunDir);
    this.counterSun.position.copy(this.sunDir).negate();
    this.sun.castShadow = this.lighting.shadows && this.sun.visible;
    this.sun.shadow.intensity = rig.shadowStrength;
    // Drawn afresh when they are next switched on.
    if (!this.sun.castShadow) this.shadowState.length = 0;
    this.applyCatcherSun();
    this.applyGlobeSun();
  }

  /** The same sun for the globe's own shadows (3D Tiles, terrain), as dark as ours on it. */
  private applyGlobeSun() {
    this.globe?.setSun(this.sun.castShadow
      ? {
          direction: this.sunDir.toArray() as [number, number, number],
          darkness: 1 - SHADOW_CATCHER_OPACITY * this.sun.shadow.intensity,
        }
      : null);
  }

  /** The catcher's sun casts while the sun does and the globe's surface casts too; see `catcherSun`. */
  private applyCatcherSun() {
    const on = this.sun.castShadow && this.globeCasters.length > 0;
    this.catcherSun.castShadow = on;
    this.catcherSun.visible = on;
    this.catcherSun.shadow.intensity = this.sun.shadow.intensity;
  }

  /** Each visible model's extent on the ground, where the globe's surface does not cast. */
  private modelFootprints(): Footprint[] {
    const footprints: Footprint[] = [];
    const box = new THREE.Box3();
    for (const model of this.models.values()) {
      if (!model.group.visible) continue;
      box.makeEmpty();
      for (const batch of model.batches) box.expandByObject(batch.mesh);
      if (!box.isEmpty()) footprints.push({ minX: box.min.x, maxX: box.max.x, minZ: box.min.z, maxZ: box.max.z });
    }
    return footprints;
  }

  /**
   * The globe's surface as a shadow caster: a copy of the depth occluder (the
   * visible ground, coarse, for hills) and of the shadow catcher (round the
   * models, finer, for the 3D Tiles' buildings), lowered and with the models'
   * footprints cut out (`globeShadowCaster`). Drawn only into the sun's shadow
   * map: its draw range is empty except while that map is drawn (three picks
   * shadow casters by the view camera's layers, so a layer cannot do it), so
   * it is not seen, and not in the catcher's sun's map. So terrain
   * and 3D Tiles shade the model and the context, which Cesium, on its own
   * canvas, cannot. Rebuilt when the surface or the models' footprints change.
   */
  private refreshGlobeCasters() {
    const sources = [this.depthProxy, this.globeShadowCatcher].filter((mesh): mesh is THREE.Mesh => mesh !== null);
    const footprints = this.modelFootprints();
    const key = JSON.stringify([
      sources.map((mesh) => this.shadowIds.get(mesh.geometry) ?? 0),
      footprints.map((footprint) => [footprint.minX, footprint.maxX, footprint.minZ, footprint.maxZ].map((value) => Math.round(value * 10))),
    ]);
    if (key === this.globeCasterKey) return;
    this.globeCasterKey = key;

    for (const caster of this.globeCasters) {
      this.scene.remove(caster);
      caster.geometry.dispose();
      (caster.material as THREE.Material).dispose();
    }
    this.globeCasters = [];
    // Where the catcher's finer grid casts, the occluder's coarse one does not.
    const catcherBox = this.globeShadowCatcher ? new THREE.Box3().setFromObject(this.globeShadowCatcher) : null;
    const covered = catcherBox && !catcherBox.isEmpty()
      ? { minX: catcherBox.min.x, maxX: catcherBox.max.x, minZ: catcherBox.min.z, maxZ: catcherBox.max.z }
      : undefined;
    for (const source of sources) {
      const positions = source.geometry.getAttribute("position");
      const index = source.geometry.index;
      if (!(positions?.array instanceof Float32Array) || !index) continue;
      const caster = globeShadowCaster(
        { positions: positions.array, indices: Uint32Array.from(index.array as ArrayLike<number>) },
        footprints,
        source === this.depthProxy ? covered : undefined,
      );
      if (!caster) continue;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.BufferAttribute(caster.positions, 3));
      geometry.setIndex(new THREE.BufferAttribute(caster.indices, 1));
      const mesh = new THREE.Mesh(
        geometry,
        new THREE.MeshBasicMaterial({
          colorWrite: false,
          // A surface, not a solid, and wound however Cesium's samples fell.
          side: THREE.DoubleSide,
          // Sections cut the globe too (`Globe#setSectionPlanes`).
          clippingPlanes: this.clipPlanes,
          clipShadows: true,
        }),
      );
      geometry.setDrawRange(0, 0);
      const sunCamera = this.sun.shadow.camera;
      mesh.onBeforeShadow = (_renderer, _object, _camera, shadowCamera, drawn) => {
        drawn.drawRange.count = shadowCamera === sunCamera ? Infinity : 0;
      };
      mesh.onAfterShadow = (_renderer, _object, _camera, _shadowCamera, drawn) => {
        drawn.drawRange.count = 0;
      };
      mesh.castShadow = true;
      mesh.receiveShadow = false;
      this.globeCasters.push(mesh);
      this.scene.add(mesh);
    }
    this.applyCatcherSun();
  }

  /**
   * Redraw the shadow map only when what casts the shadows has changed: the
   * sun, the models (loaded, moved, hidden, isolated), the context, or the
   * section planes. They stay put in the world as the camera moves, so most
   * frames reuse the last one, and orbiting a large model with shadows on
   * costs no more than without.
   */
  private updateShadows() {
    if (!this.sun.castShadow) return;
    this.fitShadow();
    const state = this.shadowStateNow;
    state.length = 0;
    const id = (object: object) => {
      let value = this.shadowIds.get(object);
      if (value === undefined) {
        value = this.nextShadowId++;
        this.shadowIds.set(object, value);
      }
      return value;
    };
    const geometryState = (mesh: THREE.Mesh) => {
      const index = mesh.geometry.index;
      state.push(id(mesh), mesh.visible ? 1 : 0, index ? id(index) : 0, index?.version ?? 0, mesh.geometry.drawRange.count);
    };
    const shadowCamera = this.sun.shadow.camera;
    state.push(...this.sun.position.toArray(), ...this.sun.target.position.toArray(), shadowCamera.right, shadowCamera.near, shadowCamera.far);
    for (const plane of this.clipPlanes) state.push(plane.normal.x, plane.normal.y, plane.normal.z, plane.constant);
    for (const model of this.models.values()) {
      const group = model.group;
      state.push(group.visible ? 1 : 0, ...group.position.toArray(), group.rotation.y, group.scale.x);
      for (const batch of model.batches) geometryState(batch.mesh);
    }
    if (this.contextMesh) {
      state.push(...this.contextMesh.position.toArray());
      geometryState(this.contextMesh);
    }
    if (this.globeShadowCatcher) geometryState(this.globeShadowCatcher);
    if (this.depthProxy) geometryState(this.depthProxy);
    const previous = this.shadowState;
    if (previous.length === state.length && previous.every((value, at) => value === state[at])) return;
    // Ids for the surfaces, so the casters' key can tell a new one from the last.
    for (const source of [this.depthProxy, this.globeShadowCatcher]) if (source) id(source.geometry);
    this.refreshGlobeCasters();
    this.renderer.shadowMap.needsUpdate = true;
    this.shadowState = state;
    this.shadowStateNow = previous;
  }

  /**
   * Fit the sun's shadow camera round the visible models: square on to the
   * sun, as wide as they are. Every frame while shadows are on, so it follows
   * models loaded, moved or hidden; the box changes only when they do, so the
   * shadows do not shimmer as the camera moves.
   *
   * As wide as the models is wide enough: a shadow falls straight down the
   * sun's direction, so anything shading the models, and anywhere their
   * shadow lands, is in the same column. Deep enough, though, to reach along
   * that column to the context model and the globe's surface, toward the sun
   * (a taller neighbour) and away from it (the ground the long shadow of a low
   * sun lands on), up to `SHADOW_REACH`.
   */
  private fitShadow() {
    const box = this.shadowBox.makeEmpty();
    for (const model of this.models.values()) {
      if (!model.group.visible) continue;
      for (const batch of model.batches) box.expandByObject(batch.mesh);
    }
    if (box.isEmpty()) return;
    const centre = box.getCenter(new THREE.Vector3());
    const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 1);

    let towardSun = radius;
    let awayFromSun = radius;
    let width = radius;
    const corner = new THREE.Vector3();
    const reach = new THREE.Box3();
    // The context and the globe's surface (the catcher round the models, the
    // occluder over the visible ground) receive and, now, cast: a hill or a
    // 3D Tiles block toward the sun shades the model.
    for (const receiver of [this.contextMesh, this.globeShadowCatcher, this.depthProxy]) {
      if (!receiver?.visible) continue;
      reach.setFromObject(receiver);
      if (reach.isEmpty()) continue;
      for (let index = 0; index < 8; index += 1) {
        corner.set(
          index & 1 ? reach.max.x : reach.min.x,
          index & 2 ? reach.max.y : reach.min.y,
          index & 4 ? reach.max.z : reach.min.z,
        ).sub(centre);
        const along = corner.dot(this.sunDir);
        towardSun = Math.max(towardSun, Math.min(along, SHADOW_REACH));
        awayFromSun = Math.max(awayFromSun, Math.min(-along, SHADOW_REACH));
        // The context's own 3D data casts round it too, so the camera widens
        // to it (within `CONTEXT_SHADOW_RADIUS`). The globe's surface casts
        // only within the models' column, which is as wide as they are.
        if (receiver === this.contextMesh) width = Math.max(width, Math.min(corner.length(), CONTEXT_SHADOW_RADIUS));
      }
    }

    const distance = towardSun + radius * 0.5;
    this.sun.target.position.copy(centre);
    this.sun.position.copy(centre).addScaledVector(this.sunDir, distance);
    this.sun.target.updateMatrixWorld();
    this.sun.updateMatrixWorld();
    const camera = this.sun.shadow.camera;
    const near = radius * 0.25;
    const far = distance + awayFromSun + radius * 0.5;
    if (camera.right !== width || camera.near !== near || camera.far !== far) {
      camera.left = camera.bottom = -width;
      camera.right = camera.top = width;
      camera.near = near;
      camera.far = far;
      camera.updateProjectionMatrix();
    }
    // A distance in the world, set in the camera's depth range. At least the
    // old one; and as a low sun grazes the ground, its depth changes by a
    // texel's width over the sun's slope from one texel to the next, so the
    // bias must cover that or the ground shades itself in rings (acne).
    const texel = (2 * width) / this.sun.shadow.mapSize.x;
    const slope = Math.max(this.sunDir.y, 0.035) / Math.sqrt(Math.max(1 - this.sunDir.y ** 2, 1e-6));
    const bias = Math.max(SHADOW_BIAS_PER_RADIUS * radius, (1.5 * texel) / slope);
    this.sun.shadow.bias = -bias / (far - near);

    // The catcher's sun, from the same place through the same box.
    this.catcherSun.position.copy(this.sun.position);
    this.catcherSun.updateMatrixWorld();
    const catcherCamera = this.catcherSun.shadow.camera;
    if (catcherCamera.right !== width || catcherCamera.near !== near || catcherCamera.far !== far) {
      catcherCamera.left = catcherCamera.bottom = -width;
      catcherCamera.right = catcherCamera.top = width;
      catcherCamera.near = near;
      catcherCamera.far = far;
      catcherCamera.updateProjectionMatrix();
    }
    this.catcherSun.shadow.bias = this.sun.shadow.bias;
  }

  getLightIntensityScale(): number {
    return this.lightIntensityScale;
  }

  /** Adjust the completed image after lighting and before display output. */
  setExposure(value: number) {
    this.renderer.toneMappingExposure = value;
  }

  getExposure(): number {
    return this.renderer.toneMappingExposure;
  }

  /** Width of annotation and grid lines, in CSS pixels. */
  setAnnotationLineWidth(width: number) {
    if (!(width > 0)) return;
    this.annotationLineWidth = width;
    for (const model of this.models.values()) {
      model.annotations?.setLineWidth(width);
      model.grids?.setLineWidth(width);
    }
  }

  /** Width (CSS pixels, 0 = off) and colour of the edges drawn by the model material. */
  setEdgeStyle(style: { width?: number; colour?: string }) {
    if (style.width !== undefined) this.edgeUniforms.uEdgeWidth.value = style.width;
    if (style.colour !== undefined) this.edgeUniforms.uEdgeColour.value.set(style.colour);
  }

  getEdgeWidth(): number {
    return this.edgeUniforms.uEdgeWidth.value;
  }

  /** Show or hide the authored IFC origin of every loaded model. */
  setOriginsVisible(visible: boolean) {
    this.originsVisible = visible;
    for (const model of this.models.values()) {
      model.originMarker.visible = visible;
      if (model.siteMarker) model.siteMarker.visible = visible;
    }
  }

  /**
   * Put (or, with null, remove) the `IfcSite` pin of a model, given where the
   * site's latitude/longitude falls in the model's own IFC axes, in metres. It
   * shows with the model origins and is placed like them: in the model's
   * group, so it follows the model, and relative to the RTC shift.
   */
  setSiteMarker(modelId: string, ifcMetres: Vec3 | null) {
    const model = this.models.get(modelId);
    if (!model) return;

    if (!ifcMetres) {
      if (model.siteMarker) {
        disposeObject(model.siteMarker);
        model.siteMarker = undefined;
      }
      return;
    }

    if (!model.siteMarker) {
      model.siteMarker = createSiteMarker();
      model.group.add(model.siteMarker);
    }
    // The origin marker sits at minus the RTC shift, which is the IFC origin
    // in this group's frame; the site is offset from it by its IFC position.
    const [x, y, z] = ifcToRender(ifcMetres);
    model.siteMarker.position.set(
      model.originMarker.position.x + x,
      model.originMarker.position.y + y,
      model.originMarker.position.z + z,
    );
    model.siteMarker.visible = this.originsVisible;
  }

  /** Keep every origin tripod approximately 68 CSS pixels long on screen. */
  private updateOriginMarkerScales() {
    if (!this.originsVisible || this.canvas.clientHeight === 0) return;

    const markerWorldPosition = new THREE.Vector3();
    for (const model of this.models.values()) {
      model.originMarker.getWorldPosition(markerWorldPosition);
      const worldPerPixel =
        this.camera instanceof THREE.PerspectiveCamera
          ? (2 *
              this.camera.position.distanceTo(markerWorldPosition) *
              Math.tan((this.camera.fov * Math.PI) / 360)) /
            this.canvas.clientHeight
          : ((this.camera.top - this.camera.bottom) / this.camera.zoom) /
            this.canvas.clientHeight;
      const parentScale = Math.max(Math.abs(model.group.scale.x), 0.0001);
      model.originMarker.scale.setScalar((worldPerPixel * 68) / parentScale);

      if (model.siteMarker) {
        // Its own distance: the pin can be far from the origin.
        model.siteMarker.getWorldPosition(markerWorldPosition);
        const sitePerPixel =
          this.camera instanceof THREE.PerspectiveCamera
            ? (2 *
                this.camera.position.distanceTo(markerWorldPosition) *
                Math.tan((this.camera.fov * Math.PI) / 360)) /
              this.canvas.clientHeight
            : worldPerPixel;
        model.siteMarker.scale.setScalar((sitePerPixel * 68) / parentScale);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Per-entity appearance
  // -------------------------------------------------------------------------

  /**
   * Highlight a selection and restore everything else.
   *
   * Writes the per-vertex colour attribute rather than swapping materials,
   * because a selection can span several entities inside one batch.
   */
  setSelection(refs: Array<{ modelId: string; expressId: number }>) {
    this.selectionRefs = refs;
    this.repaintColours();
  }

  /**
   * Paint elements in chosen colours (clash detection's red and blue, a BCF
   * viewpoint's colouring). Underneath the selection highlight: a selected
   * element is always the selection colour. Translucent elements keep their
   * own opacity.
   */
  setHighlights(entries: Array<{ modelId: string; expressId: number; colour: string }>) {
    this.highlights = entries;
    this.repaintColours();
  }

  /**
   * A lens's colours (`lib/lens/`), keyed `modelId#expressId`. Beneath
   * highlights and the selection: a clash or an IDS failure shown on top of a
   * lens is still that colour, and a selected element is still the selection.
   */
  setLensColours(colours: ReadonlyMap<string, string> | null) {
    this.lensColours = colours;
    this.repaintColours();
  }

  // -------------------------------------------------------------------------
  // Realistic materials (lib/viewer/realistic/)
  // -------------------------------------------------------------------------

  /**
   * The distinct opaque colours each element is drawn in, as authored (the
   * vertex buffers hold the IFC colour unconverted). Several when an element
   * has several styled parts. Translucent parts are left out: glass is never
   * textured.
   */
  surfaceColours(modelId: string): Map<number, Array<[number, number, number]>> {
    const out = new Map<number, Array<[number, number, number]>>();
    const model = this.models.get(modelId);
    if (!model) return out;
    for (const [expressId, spans] of model.ranges) {
      const colours: Array<[number, number, number]> = [];
      for (const span of spans) {
        const batch = model.batches[span.batch];
        if (batch.transparent || span.count === 0) continue;
        const at = span.start * 4;
        const rgb: [number, number, number] = [batch.baseColours[at], batch.baseColours[at + 1], batch.baseColours[at + 2]];
        if (!colours.some((c) => c[0] === rgb[0] && c[1] === rgb[1] && c[2] === rgb[2])) colours.push(rgb);
      }
      if (colours.length) out.set(expressId, colours);
    }
    return out;
  }

  /** Replace the texture arrays every model draws its realistic materials from. */
  setSurfaceTextureLayers(layers: SurfaceTextureLayer[]) {
    const previous = [this.surfaceUniforms.uSurfaceMaps.value, this.surfaceUniforms.uSurfaceDetail.value];
    const kept = layers.slice(0, MAX_SURFACE_LAYERS);
    if (kept.length === 0) {
      this.surfaceUniforms.uSurfaceMaps.value = emptySurfaceMaps();
      this.surfaceUniforms.uSurfaceDetail.value = emptySurfaceDetail();
    } else {
      kept.forEach((layer, index) => {
        this.surfaceUniforms.uSurfaceScale.value[index].set(layer.metres[0], layer.metres[1]);
        this.surfaceUniforms.uSurfaceMean.value[index].set(...layer.mean);
      });
      const anisotropy = this.renderer.capabilities.getMaxAnisotropy();
      this.surfaceUniforms.uSurfaceMaps.value = surfaceArray(
        kept.map((layer) => layer.pixels),
        kept[0].size,
        THREE.SRGBColorSpace,
        anisotropy,
      );
      // Numbers, not colours: never decoded from sRGB.
      this.surfaceUniforms.uSurfaceDetail.value = surfaceArray(
        kept.map((layer) => layer.detail),
        kept[0].detailSize,
        THREE.NoColorSpace,
        anisotropy,
      );
    }
    for (const texture of previous) texture.dispose();
  }

  /**
   * Which texture layer each element's parts draw (`pick` answers the layer
   * index, or -1 for none), from its own authored colour.
   */
  setSurfaceTextures(
    modelId: string,
    pick: (expressId: number, colour: [number, number, number]) => number,
  ) {
    const model = this.models.get(modelId);
    if (!model) return;
    for (const batch of model.batches) resetSurfaceLayers(batch);
    for (const [expressId, spans] of model.ranges) {
      // An element with its own texture keeps it, on every part.
      if (model.ownTextured.has(expressId)) continue;
      for (const span of spans) {
        const batch = model.batches[span.batch];
        if (batch.transparent || span.count === 0) continue;
        const at = span.start * 4;
        const layer = pick(expressId, [batch.baseColours[at], batch.baseColours[at + 1], batch.baseColours[at + 2]]);
        if (layer >= 0 && layer < MAX_SURFACE_LAYERS) {
          batch.baseSurfaceLayers.fill(layer + 1, span.start, span.start + span.count);
        }
      }
    }
    this.surfaceUniforms.uSurfaceOn.value = 1;
    this.repaintColours();
  }

  /** Plain IFC colours again, everywhere. */
  clearSurfaceTextures() {
    for (const model of this.models.values()) {
      for (const batch of model.batches) resetSurfaceLayers(batch);
    }
    this.surfaceUniforms.uSurfaceOn.value = 0;
    this.setSurfaceTextureLayers([]);
    this.repaintColours();
  }

  /** How many vertices draw a texture, for tests: `data-surface-textured`. */
  get texturedVertexCount(): number {
    if (!this.surfaceUniforms.uSurfaceOn.value) return 0;
    let count = 0;
    for (const model of this.models.values()) {
      for (const batch of model.batches) {
        const layers = (batch.geometry.getAttribute("aSurfaceLayer") as THREE.BufferAttribute).array as Float32Array;
        for (let i = 0; i < layers.length; i += 1) if (layers[i] > 0) count += 1;
      }
    }
    return count;
  }

  private lensColours: ReadonlyMap<string, string> | null = null;
  private selectionRefs: Array<{ modelId: string; expressId: number }> = [];
  private highlights: Array<{ modelId: string; expressId: number; colour: string }> = [];

  /** Base colours, then highlights, then the selection on top. */
  private repaintColours() {
    const refs = this.selectionRefs;
    for (const model of this.models.values()) {
      for (const batch of model.batches) {
        const colours = batch.geometry.getAttribute("color") as THREE.BufferAttribute;
        (colours.array as Float32Array).set(batch.baseColours);
        colours.needsUpdate = true;
        const layers = batch.geometry.getAttribute("aSurfaceLayer") as THREE.BufferAttribute;
        (layers.array as Float32Array).set(batch.baseSurfaceLayers);
        layers.needsUpdate = true;
      }
    }
    // Whatever paints over the base colour paints over the texture too.
    const untexture = (batch: Batch, span: { start: number; count: number }) => {
      const layers = batch.geometry.getAttribute("aSurfaceLayer") as THREE.BufferAttribute;
      (layers.array as Float32Array).fill(0, span.start, span.start + span.count);
      layers.needsUpdate = true;
    };

    const colour = new THREE.Color();
    if (this.lensColours) {
      // Decoded once per distinct colour: a lens has a handful, over every element.
      const decoded = new Map<string, THREE.Color>();
      for (const [key, css] of this.lensColours) {
        const at = key.lastIndexOf("#");
        const model = this.models.get(key.slice(0, at));
        const spans = model?.ranges.get(Number(key.slice(at + 1)));
        if (!model || !spans) continue;
        let linear = decoded.get(css);
        if (!linear) {
          linear = new THREE.Color(css);
          decoded.set(css, linear);
        }
        for (const span of spans) {
          const colours = model.batches[span.batch].geometry.getAttribute("color") as THREE.BufferAttribute;
          const array = colours.array as Float32Array;
          for (let v = span.start; v < span.start + span.count; v += 1) {
            array[v * 4] = linear.r;
            array[v * 4 + 1] = linear.g;
            array[v * 4 + 2] = linear.b;
          }
          colours.needsUpdate = true;
          untexture(model.batches[span.batch], span);
        }
      }
    }
    for (const entry of this.highlights) {
      const model = this.models.get(entry.modelId);
      const spans = model?.ranges.get(entry.expressId);
      if (!model || !spans) continue;
      // `THREE.Color` decodes the CSS value to linear RGB, which is the
      // colour space of the vertex buffers (see SELECTION_COLOUR).
      colour.set(entry.colour);
      for (const span of spans) {
        const colours = model.batches[span.batch].geometry.getAttribute(
          "color",
        ) as THREE.BufferAttribute;
        const array = colours.array as Float32Array;
        for (let v = span.start; v < span.start + span.count; v += 1) {
          array[v * 4] = colour.r;
          array[v * 4 + 1] = colour.g;
          array[v * 4 + 2] = colour.b;
        }
        colours.needsUpdate = true;
        untexture(model.batches[span.batch], span);
      }
    }

    for (const ref of refs) {
      const model = this.models.get(ref.modelId);
      const spans = model?.ranges.get(ref.expressId);
      if (!model || !spans) continue;

      for (const span of spans) {
        const colours = model.batches[span.batch].geometry.getAttribute(
          "color",
        ) as THREE.BufferAttribute;
        const array = colours.array as Float32Array;
        for (let v = span.start; v < span.start + span.count; v += 1) {
          array[v * 4] = SELECTION_COLOUR.r;
          array[v * 4 + 1] = SELECTION_COLOUR.g;
          array[v * 4 + 2] = SELECTION_COLOUR.b;
          array[v * 4 + 3] = 1;
        }
        colours.needsUpdate = true;
        untexture(model.batches[span.batch], span);
      }
    }
    this.repaintAnnotations();
  }

  /** The same colours on annotations and grids: a lens, then highlights, then the selection, each over the last. */
  private repaintAnnotations() {
    const byModel = new Map<string, Map<number, THREE.Color>>();
    const paint = (modelId: string, expressId: number, colour: THREE.Color) => {
      const model = this.models.get(modelId);
      if (!model?.annotations && !model?.grids) return;
      let colours = byModel.get(modelId);
      if (!colours) byModel.set(modelId, (colours = new Map()));
      colours.set(expressId, colour);
    };
    const split = (key: string): [string, number] => {
      const at = key.lastIndexOf("#");
      return [key.slice(0, at), Number(key.slice(at + 1))];
    };
    if (this.lensColours) for (const [key, css] of this.lensColours) paint(...split(key), new THREE.Color(css));
    for (const entry of this.highlights) paint(entry.modelId, entry.expressId, new THREE.Color(entry.colour));
    for (const ref of this.selectionRefs) paint(ref.modelId, ref.expressId, SELECTION_COLOUR);
    for (const [modelId, model] of this.models) {
      const colours = byModel.get(modelId) ?? new Map<number, THREE.Color>();
      model.annotations?.paint(colours);
      model.grids?.paint(colours);
    }
  }

  /**
   * Show only the entities `isVisible` accepts.
   *
   * Rebuilds each batch's index buffer. Deliberately O(triangles): the cost
   * lands on an explicit user action (hide, isolate, filter), never per frame.
   */
  setEntityVisibility(
    modelId: string,
    isVisible: (expressId: number) => boolean,
    /** Shown, but see-through — a lens's ghosts. Drawn by the batch's ghost mesh. */
    isTranslucent?: (expressId: number) => boolean,
  ) {
    const model = this.models.get(modelId);
    if (!model) return;
    model.visibility = { isVisible, isTranslucent };

    let total = 0;
    let shown = 0;
    let seeThrough = 0;
    for (const batch of model.batches) {
      const mask = this.envelopeOnly ? batch.envelopeMask : undefined;
      const hiddenPatch = batch.envelopePatch === true && !this.envelopeOnly;
      // A patch is drawn for an element counted already.
      if (!batch.envelopePatch) for (const id of new Set(batch.entityIds)) {
        total += 1;
        if (isVisible(id)) shown += 1;
        if (isVisible(id) && isTranslucent?.(id)) seeThrough += 1;
      }
      const kept = hiddenPatch ? new Uint32Array(0) : visibleIndices(
        batch.allIndices,
        batch.entityIds,
        isTranslucent ? (id) => isVisible(id) && !isTranslucent(id) : isVisible,
        mask,
      );
      batch.geometry.setIndex(
        new THREE.BufferAttribute(new Uint32Array(kept), 1),
      );
      batch.geometry.index!.needsUpdate = true;

      const ghosted = isTranslucent && !hiddenPatch
        ? visibleIndices(batch.allIndices, batch.entityIds, (id) => isVisible(id) && isTranslucent(id), mask)
        : [];
      if (ghosted.length > 0) {
        const ghost = batch.ghost ?? this.createGhost(batch, model);
        ghost.geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(ghosted), 1));
        ghost.geometry.index!.needsUpdate = true;
        ghost.visible = true;
      } else if (batch.ghost) {
        batch.ghost.visible = false;
      }
    }

    model.annotations?.setVisibility(isVisible);
    model.grids?.setVisibility(isVisible);
    this.markSectionCapsDirty();

    const marker = document.querySelector<HTMLElement>("[data-rendered-models]");
    if (marker) {
      marker.dataset.visibleEntities = `${shown}/${total}`;
      marker.dataset.translucentEntities = String(seeThrough);
    }
  }

  // -------------------------------------------------------------------------
  // Envelope
  // -------------------------------------------------------------------------

  /**
   * Find the triangles seen from outside (`envelope.ts`), over every model
   * drawn now: hidden elements and hidden models neither count nor block the
   * view, so hiding terrain or spaces first changes the answer. Keeps the
   * result on each batch for `setEnvelopeOnly`, and adds the patches for
   * triangles only a sliver of which is seen as batches of their own. A model
   * added afterwards has none, and is drawn whole.
   */
  async computeEnvelope(options: EnvelopeOptions): Promise<EnvelopeResult> {
    const parts: Array<{ model: ModelScene; batch: Batch; triangles: Uint32Array }> = [];
    const sources: EnvelopeSource[] = [];
    this.scene.updateMatrixWorld();
    for (const model of this.models.values()) {
      if (!model.group.visible) continue;
      const isVisible = model.visibility?.isVisible ?? (() => true);
      for (const batch of model.batches) {
        if (batch.envelopePatch) continue;
        const position = batch.geometry.getAttribute("position") as THREE.BufferAttribute;
        const expanded = expandVisibleTriangles(position.array, batch.allIndices, batch.entityIds, isVisible);
        parts.push({ model, batch, triangles: expanded.triangles });
        sources.push({ positions: expanded.positions, matrixWorld: batch.mesh.matrixWorld.clone() });
      }
    }

    const outcome = await computeEnvelopeTriangles(this.renderer, sources, options);

    const result: EnvelopeResult = {
      triangles: 0,
      totalTriangles: 0,
      replacedTriangles: 0,
      patchTriangles: 0,
      drawnBefore: 0,
      drawnAfter: 0,
      elements: [],
    };
    const elements = new Set<string>();
    const addElement = (modelId: string, expressId: number) => {
      const key = `${modelId}#${expressId}`;
      if (elements.has(key)) return;
      elements.add(key);
      result.elements.push({ modelId, expressId });
    };
    // The model went, or was reloaded, while the views were drawn.
    const current = (model: ModelScene) => this.models.get(model.modelId) === model;

    for (const model of new Set(parts.map((p) => p.model))) if (current(model)) this.removeEnvelopePatches(model);

    // Every envelope triangle in world space — the kept ones, then the patches'
    // pieces — and where each came from: its batch, a vertex of the element for
    // its colour, and which original triangle it is if it is one.
    const soup: number[] = [];
    const origins: Array<{ part: number; vertex: number; triangle?: number }> = [];
    const point = new THREE.Vector3();
    parts.forEach(({ model, batch, triangles }, i) => {
      if (!current(model)) return;
      const local = sources[i].positions;
      outcome.keep[i].forEach((keep, t) => {
        result.totalTriangles += 1;
        if (!keep) return;
        for (let k = 0; k < 9; k += 3) {
          point.fromArray(local, t * 9 + k).applyMatrix4(sources[i].matrixWorld);
          soup.push(point.x, point.y, point.z);
        }
        origins.push({ part: i, vertex: batch.allIndices[triangles[t] * 3], triangle: triangles[t] });
      });
    });
    for (const patch of outcome.patches) {
      const { model, batch, triangles } = parts[patch.source];
      if (!current(model)) continue;
      const vertex = batch.allIndices[triangles[patch.triangle] * 3];
      for (let i = 0; i < patch.positions.length; i += 9) {
        for (let k = 0; k < 9; k++) soup.push(patch.positions[i + k]);
        origins.push({ part: patch.source, vertex });
      }
      result.replacedTriangles += 1;
      result.patchTriangles += patch.positions.length / 9;
    }
    result.drawnBefore = origins.length;

    // Coplanar neighbours of one element and one colour merged (`envelope-simplify.ts`).
    const positions = Float64Array.from(soup);
    const colourKey = ({ part, vertex }: { part: number; vertex: number }) => {
      const { model, batch } = parts[part];
      const c = batch.baseColours;
      return `${model.modelId}#${batch.entityIds[vertex]}|${c[vertex * 4].toFixed(4)},${c[vertex * 4 + 1].toFixed(4)},${c[vertex * 4 + 2].toFixed(4)},${c[vertex * 4 + 3].toFixed(4)}`;
    };
    const keys = new Map<string, number>();
    const groupOf = origins.map((o) => {
      const key = colourKey(o);
      let n = keys.get(key);
      if (n === undefined) keys.set(key, (n = keys.size));
      return n;
    });
    const simplified = options.simplify === false
      ? { removed: new Uint8Array(origins.length), added: [] }
      : simplifyCoplanar(positions, groupOf);

    // Kept triangles still standing are drawn from the model's own buffers.
    const masks = parts.map(({ batch }) => new Uint8Array(batch.allIndices.length / 3));
    // Everything else — patches and merged groups — becomes patch batches, by element and colour.
    const extra = new Map<string, { part: number; vertex: number; positions: number[] }>();
    const addExtra = (origin: { part: number; vertex: number }, from: ArrayLike<number>, at: number, length: number) => {
      const key = colourKey(origin);
      let entry = extra.get(key);
      if (!entry) extra.set(key, (entry = { part: origin.part, vertex: origin.vertex, positions: [] }));
      for (let k = 0; k < length; k++) entry.positions.push(from[at + k]);
    };
    origins.forEach((origin, t) => {
      const { model, batch } = parts[origin.part];
      addElement(model.modelId, batch.entityIds[origin.vertex]);
      if (simplified.removed[t]) return;
      if (origin.triangle !== undefined) {
        masks[origin.part][origin.triangle] = 1;
        result.triangles += 1;
      } else {
        addExtra(origin, positions, t * 9, 9);
      }
    });
    for (const group of simplified.added) {
      addExtra(origins[group.representative], group.positions, 0, group.positions.length);
    }
    parts.forEach(({ model, batch }, i) => {
      if (current(model)) batch.envelopeMask = masks[i];
    });

    // In each model's own frame, coloured as the element is.
    const patchMeshes = new Map<ModelScene, MeshView[]>();
    const inverse = new THREE.Matrix4();
    let drawn = result.triangles;
    for (const { part, vertex, positions: world } of extra.values()) {
      const { model, batch } = parts[part];
      inverse.copy(batch.mesh.matrixWorld).invert();
      const local = new Float32Array(world.length);
      for (let i = 0; i < local.length; i += 3) point.fromArray(world, i).applyMatrix4(inverse).toArray(local, i);
      const n = new THREE.Vector3().fromBufferAttribute(batch.geometry.getAttribute("normal") as THREE.BufferAttribute, vertex);
      const normals = new Float32Array(local.length);
      for (let i = 0; i < normals.length; i += 3) n.toArray(normals, i);
      const c = batch.baseColours.subarray(vertex * 4, vertex * 4 + 4);
      // `mergeMeshes` scales a translucent alpha again: undo it once.
      const alpha = batch.transparent && c[3] < 0.99 ? c[3] / TRANSLUCENT_OPACITY_SCALE : c[3];
      const meshes = patchMeshes.get(model) ?? [];
      meshes.push({
        expressId: batch.entityIds[vertex],
        positions: local,
        normals,
        indices: Uint32Array.from({ length: local.length / 3 }, (_, k) => k),
        color: [c[0], c[1], c[2], alpha],
        origin: [0, 0, 0],
      });
      patchMeshes.set(model, meshes);
      drawn += local.length / 9;
    }
    result.drawnAfter = drawn;
    for (const [model, meshes] of patchMeshes) {
      for (const group of planBatches(meshes)) this.addEnvelopePatch(model, mergeMeshes(group, { edges: true }));
    }

    for (const model of new Set(parts.map((p) => p.model))) if (current(model)) this.reapplyVisibility(model);
    this.markSectionCapsDirty();
    return result;
  }

  /**
   * One patch batch, built as `setModelGeometry` builds the model's own (an
   * untextured one), so picking, selection, lenses and edges treat it alike.
   */
  private addEnvelopePatch(model: ModelScene, merged: MergedBatch) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(merged.positions, 3));
    geometry.setAttribute("normal", new THREE.BufferAttribute(merged.normals, 3));
    geometry.setAttribute("color", new THREE.BufferAttribute(merged.colours, 4));
    geometry.setIndex(new THREE.BufferAttribute(merged.indices, 1));
    if (merged.edgeMask) geometry.setAttribute("aEdgeMask", new THREE.BufferAttribute(merged.edgeMask, 1));
    const surfaceLayers = new Float32Array(merged.entityIds.length);
    geometry.setAttribute("aSurfaceLayer", new THREE.BufferAttribute(surfaceLayers.slice(), 1));
    geometry.computeBoundingSphere();
    const fillMaterial = this.material(merged.transparent, false);
    const mesh = new THREE.Mesh(geometry, fillMaterial);
    mesh.castShadow = !merged.transparent;
    mesh.receiveShadow = true;

    const batchIndex = model.batches.length;
    for (const [expressId, spans] of merged.spans) {
      const existing = model.ranges.get(expressId) ?? [];
      for (const span of spans) existing.push({ batch: batchIndex, ...span });
      model.ranges.set(expressId, existing);
    }
    // Pushed onto the same array: a texture still decoding checks it by identity.
    model.batches.push({
      mesh,
      geometry,
      entityIds: merged.entityIds,
      allIndices: merged.indices,
      baseColours: merged.colours.slice(),
      baseSurfaceLayers: surfaceLayers,
      transparent: merged.transparent,
      ownTexture: false,
      fillMaterial,
      envelopePatch: true,
    });
    model.group.add(mesh);
    // Selection and highlights are painted per span: paint the new spans too.
    this.repaintColours();
  }

  /** Take a model's patch batches away, and their spans with them. */
  private removeEnvelopePatches(model: ModelScene) {
    const first = model.batches.findIndex((b) => b.envelopePatch);
    if (first < 0) return;
    for (const batch of model.batches.splice(first)) {
      model.group.remove(batch.mesh);
      batch.geometry.dispose();
      batch.fillMaterial.dispose();
    }
    for (const [expressId, spans] of model.ranges) {
      const kept = spans.filter((span) => span.batch < first);
      if (kept.length === 0) model.ranges.delete(expressId);
      else if (kept.length !== spans.length) model.ranges.set(expressId, kept);
    }
  }

  /**
   * The envelope as it is drawn now, element by element: the triangles kept
   * whole and the patches, of the elements still shown. Positions are in one
   * frame for every model — `referenceModelId`'s own render frame (Y-up
   * metres, before its RTC shift is added back) — so a federation exports
   * where it is drawn. Null when no envelope has been computed.
   */
  getEnvelopeGeometry(referenceModelId: string): {
    elements: Array<{ modelId: string; expressId: number; colour: [number, number, number, number]; positions: Float64Array }>;
  } | null {
    const reference = this.models.get(referenceModelId);
    if (!reference) return null;
    this.scene.updateMatrixWorld();
    const toReference = new THREE.Matrix4().copy(reference.group.matrixWorld).invert();
    const byElement = new Map<string, { modelId: string; expressId: number; colour: [number, number, number, number]; positions: number[] }>();
    const point = new THREE.Vector3();
    let computed = false;
    for (const model of this.models.values()) {
      if (!model.group.visible) continue;
      const isVisible = model.visibility?.isVisible ?? (() => true);
      const matrix = new THREE.Matrix4().multiplyMatrices(toReference, model.group.matrixWorld);
      for (const batch of model.batches) {
        if (!batch.envelopePatch && !batch.envelopeMask) continue;
        computed = true;
        const position = batch.geometry.getAttribute("position") as THREE.BufferAttribute;
        const { allIndices, entityIds, envelopeMask } = batch;
        for (let t = 0; t < allIndices.length / 3; t++) {
          if (envelopeMask && envelopeMask[t] === 0) continue;
          const first = allIndices[t * 3];
          const expressId = entityIds[first];
          if (!isVisible(expressId)) continue;
          const key = `${model.modelId}#${expressId}`;
          let element = byElement.get(key);
          if (!element) {
            const c = batch.baseColours;
            element = {
              modelId: model.modelId,
              expressId,
              colour: [c[first * 4], c[first * 4 + 1], c[first * 4 + 2], c[first * 4 + 3]],
              positions: [],
            };
            byElement.set(key, element);
          }
          for (let k = 0; k < 3; k++) {
            point.fromBufferAttribute(position, allIndices[t * 3 + k]).applyMatrix4(matrix);
            element.positions.push(point.x, point.y, point.z);
          }
        }
      }
    }
    if (!computed) return null;
    return {
      elements: [...byElement.values()].map((e) => ({ ...e, positions: Float64Array.from(e.positions) })),
    };
  }

  /** Draw only the envelope (where computed), or everything again. */
  setEnvelopeOnly(on: boolean) {
    if (this.envelopeOnly === on) return;
    this.envelopeOnly = on;
    for (const model of this.models.values()) this.reapplyVisibility(model);
  }

  /** Forget the envelope and draw everything. */
  clearEnvelope() {
    for (const model of this.models.values()) {
      this.removeEnvelopePatches(model);
      for (const batch of model.batches) batch.envelopeMask = undefined;
    }
    const wasOn = this.envelopeOnly;
    this.envelopeOnly = false;
    if (wasOn) for (const model of this.models.values()) this.reapplyVisibility(model);
  }

  private reapplyVisibility(model: ModelScene) {
    const { isVisible, isTranslucent } = model.visibility ?? { isVisible: () => true };
    this.setEntityVisibility(model.modelId, isVisible, isTranslucent);
  }

  // -------------------------------------------------------------------------
  // Camera and interaction
  // -------------------------------------------------------------------------

  /**
   * Frame a box. `direction` is where the camera sits relative to it (any
   * length); the default looks from above and to one side.
   */
  fitToBounds(bounds: { min: Vec3; max: Vec3 } | null, direction?: Vec3) {
    this.leavePanorama();
    this.orbitPivot.set(null);
    if (!bounds) return;

    const box = new THREE.Box3(
      new THREE.Vector3(...bounds.min),
      new THREE.Vector3(...bounds.max),
    );
    if (box.isEmpty()) return;

    const centre = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const radius = Math.max(size.length() / 2, 1);

    const distance = perspectiveFitDistance(radius, this.perspectiveFov, this.aspectRatio);
    // Far plane follows the model, or a 40 km infrastructure alignment clips.
    // Remembered, so switching 3D tiles off restores the model's own range
    // rather than leaving the camera at planet scale.
    this.modelFar = Math.max(distance * 10, 10_000);
    this.camera.far = this.globe ? EARTH_SCALE_FAR : this.modelFar;
    this.modelNear = Math.max(distance / 10_000, 0.01);
    this.camera.near = this.modelNear;
    if (this.camera instanceof THREE.OrthographicCamera) {
      // A bounding sphere must fit both axes; portrait viewports therefore
      // need more vertical span so the horizontal diameter is not clipped.
      const viewHeight =
        (radius * 2.2) / Math.min(1, Math.max(this.aspectRatio, 0.0001));
      const planes = orthographicPlanes(viewHeight, this.aspectRatio);
      this.camera.left = planes.left;
      this.camera.right = planes.right;
      this.camera.top = planes.top;
      this.camera.bottom = planes.bottom;
      this.camera.zoom = 1;
    }
    this.camera.updateProjectionMatrix();

    const toCamera = new THREE.Vector3(...(direction ?? [1, 0.8, 1])).normalize();
    this.camera.position.copy(centre).addScaledVector(toCamera, distance);
    this.controls.target.copy(centre);
    this.orbitPivot.update();
  }

  /**
   * Keep `bounds` and the visible model origins inside the far plane without
   * moving the camera: a model added to a view the user has placed, or origins
   * shown far from the model, must not be cut off by a far plane fitted to
   * what was there before. Only ever reaches further.
   */
  coverBounds(bounds: { min: Vec3; max: Vec3 } | null) {
    const box = bounds
      ? new THREE.Box3(new THREE.Vector3(...bounds.min), new THREE.Vector3(...bounds.max))
      : new THREE.Box3();
    if (this.originsVisible) {
      const point = new THREE.Vector3();
      for (const model of this.models.values()) {
        if (!model.group.visible) continue;
        box.expandByPoint(model.originMarker.getWorldPosition(point));
        if (model.siteMarker) box.expandByPoint(model.siteMarker.getWorldPosition(point));
      }
    }
    if (box.isEmpty()) return;
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    const reach = this.camera.position.distanceTo(sphere.center) + sphere.radius;
    if (reach * 1.5 <= this.modelFar) return;
    this.modelFar = reach * 1.5;
    if (!this.globe) {
      this.camera.far = this.modelFar;
      this.camera.updateProjectionMatrix();
    }
  }

  /**
   * Render-space bounding box of a specific set of entities.
   *
   * `federationBounds` (the viewer store's own) covers every visible *model*,
   * not a subset of elements — the wrong tool for framing one failing wall
   * in a BCF viewpoint, which used to fit the camera to the whole building
   * instead. `model.ranges` already maps an expressId to its vertex spans
   * (built for `setSelection`'s per-vertex colouring), so this reads
   * positions from the same spans and carries them through the model's own
   * transform (`group.matrixWorld`) into the shared render frame.
   */
  boundsOfRefs(
    refs: Array<{ modelId: string; expressId: number }>,
  ): { min: Vec3; max: Vec3 } | null {
    const box = new THREE.Box3();
    const vertex = new THREE.Vector3();
    let found = false;

    for (const ref of refs) {
      const model = this.models.get(ref.modelId);
      const spans = model?.ranges.get(ref.expressId);
      if (!model || !spans) continue;

      model.group.updateMatrixWorld();
      for (const span of spans) {
        const positions = model.batches[span.batch].geometry.getAttribute(
          "position",
        ) as THREE.BufferAttribute;
        for (let v = span.start; v < span.start + span.count; v += 1) {
          vertex.fromBufferAttribute(positions, v).applyMatrix4(model.group.matrixWorld);
          box.expandByPoint(vertex);
          found = true;
        }
      }
    }

    if (!found || box.isEmpty()) return null;
    return { min: box.min.toArray() as Vec3, max: box.max.toArray() as Vec3 };
  }

  /**
   * One element's triangles in the shared world frame (render axes, Y up,
   * metres), for clash detection.
   *
   * Every triangle the element was built with, whether or not it is currently
   * hidden: hiding something does not make it stop being in the way.
   */
  getElementWorldGeometry(ref: {
    modelId: string;
    expressId: number;
  }): { positions: Float32Array; indices: Uint32Array } | null {
    const model = this.models.get(ref.modelId);
    const spans = model?.ranges.get(ref.expressId);
    if (!model || !spans) return null;
    model.group.updateWorldMatrix(true, false);
    const matrix = model.group.matrixWorld.elements;

    const positions: number[] = [];
    const indices: number[] = [];

    for (const span of spans) {
      const batch = model.batches[span.batch];
      if (batch.envelopePatch) continue;
      const source = batch.geometry.getAttribute("position") as THREE.BufferAttribute;
      const unshared = batch.geometry.getAttribute("aEdgeMask") !== undefined;

      // Vertices of this span, mapped to a compact local numbering.
      const local = new Map<number, number>();
      const place = (vertex: number): number => {
        let id = local.get(vertex);
        if (id === undefined) {
          id = positions.length / 3;
          local.set(vertex, id);
          const x = source.getX(vertex);
          const y = source.getY(vertex);
          const z = source.getZ(vertex);
          positions.push(
            matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12],
            matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13],
            matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14],
          );
        }
        return id;
      };

      if (unshared) {
        // Every triangle owns three consecutive vertices: the span is exactly
        // its triangles.
        for (let v = span.start; v + 2 < span.start + span.count; v += 3) {
          indices.push(place(v), place(v + 1), place(v + 2));
        }
      } else {
        const end = span.start + span.count;
        const all = batch.allIndices;
        for (let i = 0; i + 2 < all.length; i += 3) {
          if (all[i] >= span.start && all[i] < end) {
            indices.push(place(all[i]), place(all[i + 1]), place(all[i + 2]));
          }
        }
      }
    }

    if (indices.length === 0) return null;
    return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
  }

  /**
   * Nearest hit under the cursor, across the whole federation.
   *
   * Two things this must get right and an obvious implementation does not:
   *
   *  - **Nearest across all models, not the first model with a hit.** Iterating
   *    models and returning the first would pick an occluded element from
   *    whichever model happened to load first.
   *  - **Respect the section planes.** three's raycaster knows nothing about
   *    clipping, so without this you can select and measure surfaces that have
   *    been sliced away and are not on screen.
   */
  /**
   * IFC tools (`pick()`) exclude context because it has no expressId.
   * Metadata inspection (`pickInspectable()`), measurements and the orbit
   * pivot (`pickPoint()`) include it to resolve the visible surface.
   */
  private raycast(
    offsetX: number,
    offsetY: number,
    includeContext = false,
  ):
    | { kind: "model"; model: ModelScene; batch: Batch; hit: THREE.Intersection }
    | { kind: "context"; mesh: THREE.Mesh; hit: THREE.Intersection }
    | null {
    const rect = this.canvas.getBoundingClientRect();
    const pointer = new THREE.Vector2(
      (offsetX / rect.width) * 2 - 1,
      -(offsetY / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(pointer, this.camera);

    const targets: THREE.Object3D[] = [];
    for (const model of this.models.values()) {
      if (!model.group.visible) continue;
      for (const batch of model.batches) targets.push(batch.mesh);
    }
    if (includeContext && this.contextMesh) targets.push(this.contextMesh);

    const hits = this.raycaster.intersectObjects(targets, false);
    // Later triangles are the visible layer when map features are coplanar.
    hits.sort((a, b) => a.object === this.contextMesh && b.object === this.contextMesh && Math.abs(a.distance - b.distance) < 1e-7
      ? (b.faceIndex ?? 0) - (a.faceIndex ?? 0) : a.distance - b.distance);
    for (const hit of hits) {
      if (!hit.face) continue;
      if (this.isClipped(hit.point)) continue;

      if (this.contextMesh && hit.object === this.contextMesh) {
        return { kind: "context", mesh: this.contextMesh, hit };
      }
      for (const model of this.models.values()) {
        const batch = model.batches.find((b) => b.mesh === hit.object);
        if (batch) return { kind: "model", model, batch, hit };
      }
    }
    return null;
  }

  private isClipped(point: THREE.Vector3): boolean {
    return this.clipPlanes.some((plane) => plane.distanceToPoint(point) < 0);
  }

  /** Pick at canvas-relative pixel coordinates. */
  pick(offsetX: number, offsetY: number): PickResult {
    const result = this.raycast(offsetX, offsetY);
    const annotation = this.pickAnnotation(offsetX, offsetY);
    if (annotation && (!result || annotation.distance <= result.hit.distance)) {
      return { modelId: annotation.modelId, expressId: annotation.expressId };
    }
    if (!result || result.kind !== "model") return null;
    return {
      modelId: result.model.modelId,
      expressId: result.batch.entityIds[result.hit.face!.a],
    };
  }

  /**
   * The annotation or grid line, label or tag under the cursor, within a few
   * pixels of a line: a one-pixel line is otherwise all but impossible to click.
   */
  private pickAnnotation(offsetX: number, offsetY: number): { modelId: string; expressId: number; distance: number } | null {
    let best: { modelId: string; expressId: number; distance: number } | null = null;
    let aimed = false;
    for (const model of this.models.values()) {
      if (!model.group.visible || (!model.annotations && !model.grids)) continue;
      if (!aimed) {
        const rect = this.canvas.getBoundingClientRect();
        this.raycaster.setFromCamera(new THREE.Vector2((offsetX / rect.width) * 2 - 1, -(offsetY / rect.height) * 2 + 1), this.camera);
        aimed = true;
      }
      // Lines are tested in the model's own units, which its scale changes.
      // A thick line is clickable anywhere on it.
      const pickPx = Math.max(ANNOTATION_PICK_PX, this.annotationLineWidth / 2 + 2);
      const threshold = (this.worldPerPixelAt(this.controls.target) * pickPx) / (model.group.scale.x || 1);
      for (const layer of [model.annotations, model.grids]) {
        const hit = layer?.raycast(this.raycaster, threshold, (point) => this.isClipped(point));
        if (hit && (!best || hit.distance < best.distance)) best = { modelId: model.modelId, ...hit };
      }
    }
    return best;
  }

  /** Inspect the nearest visible IFC element or context feature. */
  pickInspectable(offsetX: number, offsetY: number):
    | { kind: "model"; modelId: string; expressId: number }
    | { kind: "context"; featureIndex: number | null }
    | null {
    const result = this.raycast(offsetX, offsetY, true);
    const annotation = this.pickAnnotation(offsetX, offsetY);
    if (annotation && (!result || annotation.distance <= result.hit.distance)) {
      return { kind: "model", modelId: annotation.modelId, expressId: annotation.expressId };
    }
    if (!result) return null;
    if (result.kind === "context") {
      // Filtering compacts draw indices, but each triangle keeps its original
      // vertices. faceIndex would resolve the wrong feature after a hidden one.
      return { kind: "context", featureIndex: contextFeatureAt(this.contextFeatureRanges, result.hit.face!.a / 3) };
    }
    return { kind: "model", modelId: result.model.modelId, expressId: result.batch.entityIds[result.hit.face!.a] };
  }

  /**
   * One element's own solid volume and label-anchor centroid, for the volume
   * measurement tool's "element" mode. Null when the model or the entity
   * (already removed, or never had geometry) cannot be found.
   *
   * Walks every batch's triangles once, keeping the ones tagged with this
   * `expressId` — the same "all three vertices share one entity" fact
   * `visibleIndices` in `batching.ts` relies on. Computed from *local*
   * geometry, before the model group's placement transform: see
   * `meshVolume`'s own doc comment for why that is exactly as correct as
   * doing it in world space, and considerably cheaper.
   */
  getElementVolume(modelId: string, expressId: number): { volume: number; centroid: Vec3 } | null {
    const model = this.models.get(modelId);
    if (!model) return null;

    const triangles: Triangle[] = [];
    let sum: Vec3 = [0, 0, 0];
    let vertexCount = 0;

    for (const batch of model.batches) {
      if (batch.envelopePatch) continue;
      const positions = batch.geometry.getAttribute("position") as THREE.BufferAttribute;
      const normals = batch.geometry.getAttribute("normal") as THREE.BufferAttribute;
      const { allIndices, entityIds } = batch;

      for (let i = 0; i < allIndices.length; i += 3) {
        const ia = allIndices[i];
        if (entityIds[ia] !== expressId) continue;
        const ib = allIndices[i + 1];
        const ic = allIndices[i + 2];

        const a: Vec3 = [positions.getX(ia), positions.getY(ia), positions.getZ(ia)];
        const b: Vec3 = [positions.getX(ib), positions.getY(ib), positions.getZ(ib)];
        const c: Vec3 = [positions.getX(ic), positions.getY(ic), positions.getZ(ic)];

        // `meshVolume` needs every triangle wound the same way, which IFC
        // meshes cannot be assumed to have (AGENTS.md §5 — it is why
        // materials are double-sided rather than depending on winding). The
        // authored per-vertex normal stays trustworthy regardless, so it is
        // what decides whether this triangle's winding agrees with "outward"
        // — flip it when the winding-derived face normal points the other way.
        const faceNormal = cross(subtract(b, a), subtract(c, a));
        const authoredNormal: Vec3 = [
          normals.getX(ia) + normals.getX(ib) + normals.getX(ic),
          normals.getY(ia) + normals.getY(ib) + normals.getY(ic),
          normals.getZ(ia) + normals.getZ(ib) + normals.getZ(ic),
        ];
        triangles.push(dot(faceNormal, authoredNormal) >= 0 ? [a, b, c] : [a, c, b]);

        sum = [sum[0] + a[0] + b[0] + c[0], sum[1] + a[1] + b[1] + c[1], sum[2] + a[2] + b[2] + c[2]];
        vertexCount += 3;
      }
    }

    if (triangles.length === 0) return null;
    return {
      volume: meshVolume(triangles),
      centroid: [sum[0] / vertexCount, sum[1] / vertexCount, sum[2] / vertexCount],
    };
  }

  /**
   * The flat face under a screen point, for the area measurement tool's
   * "face" mode: the connected, coplanar patch of the hit entity's own
   * triangles that the click landed on (`floodFillCoplanarPatch`) — a wall's
   * face, a slab's topside. Null off the model; never reaches the context
   * mesh, which has no expressId to report (same exclusion as `pick()`).
   *
   * Collects the *whole* entity's triangles first, same as
   * `getElementVolume`, because the flood fill needs every candidate
   * neighbour available to grow into, not just the ones in the batch near
   * the seed. Local space throughout — a rigid placement transform preserves
   * area exactly as it preserves volume (see `meshVolume`'s doc comment).
   */
  pickFace(offsetX: number, offsetY: number): { modelId: string; expressId: number; triangles: Triangle[] } | null {
    const result = this.raycast(offsetX, offsetY, false);
    if (!result || result.kind !== "model") return null;

    const face = result.hit.face!;
    const expressId = result.batch.entityIds[face.a];

    const triangles: Triangle[] = [];
    let seedIndex = -1;

    for (const batch of result.model.batches) {
      const positions = batch.geometry.getAttribute("position") as THREE.BufferAttribute;
      const { allIndices, entityIds } = batch;

      for (let i = 0; i < allIndices.length; i += 3) {
        const ia = allIndices[i];
        if (entityIds[ia] !== expressId) continue;
        const ib = allIndices[i + 1];
        const ic = allIndices[i + 2];

        if (batch === result.batch && ia === face.a && ib === face.b && ic === face.c) {
          seedIndex = triangles.length;
        }
        triangles.push([
          [positions.getX(ia), positions.getY(ia), positions.getZ(ia)],
          [positions.getX(ib), positions.getY(ib), positions.getZ(ib)],
          [positions.getX(ic), positions.getY(ic), positions.getZ(ic)],
        ]);
      }
    }

    // Should always be found — the seed triangle is what raycast just hit —
    // but a click that lands exactly as geometry is swapped out from under it
    // is possible, and a null here is far better than measuring the wrong face.
    if (seedIndex === -1) return null;

    return {
      modelId: result.model.modelId,
      expressId,
      triangles: floodFillCoplanarPatch(triangles, seedIndex),
    };
  }

  /**
   * Pick a point on a surface, snapped to the nearest enabled target on the
   * triangle it hit — a corner, an edge midpoint, or the nearest point on an
   * edge — when one is close enough. Measurements use snapping; the orbit
   * pivot disables it to land exactly where pressed. Both include context
   * geometry — see `raycast()`.
   *
   * `targets` defaults to corner-only — measuring between corners is what
   * people actually want — but a face's true midpoint or an arbitrary edge
   * point has no other way to be reached, so the caller (the measure panel's
   * snap checkboxes) can ask for any combination, or none for the raw hit.
   * Skipped entirely when nothing is enabled, rather than computed and
   * discarded: reading back the triangle's vertex positions is the whole
   * cost of snapping, and there is nothing to spend it on when it is off.
   */
  pickPoint(
    offsetX: number,
    offsetY: number,
    targets: SnapTargets = { corner: true, edgeMidpoint: false, edge: false },
  ): PointPick | null {
    const result = this.raycast(offsetX, offsetY, true);
    // A scan point is a measurement point too. Whichever is nearer the camera
    // — the surface or the point — is the one the user is looking at.
    const cloudHit = this.pickPointCloud(offsetX, offsetY);
    if (cloudHit && (!result || cloudHit.distance < result.hit.distance)) {
      // The pick already is a real point of the scan, which is what snapping
      // to a corner means for a cloud.
      return { point: cloudHit.point, snapType: targets.corner ? "corner" : null };
    }
    if (!result) return null;

    const { hit } = result;
    const face = hit.face!;
    const point = hit.point.toArray() as Vec3;

    let snapped: { point: Vec3; snapped: boolean; type: SnapTargetType | null } = {
      point,
      snapped: false,
      type: null,
    };
    if (targets.corner || targets.edgeMidpoint || targets.edge) {
      // The hit point is in world space, but the mesh's vertices are local to
      // whatever carries its placement — the model's group, or (for the
      // context mesh, which has no group of its own) the mesh itself.
      // Comparing them in different frames would make snapping silently
      // never fire on anything offset from the render origin.
      const object = result.kind === "model" ? result.model.group : result.mesh;
      const geometry =
        result.kind === "model" ? result.batch.geometry : result.mesh.geometry;
      const positions = geometry.getAttribute("position") as THREE.BufferAttribute;
      const corners = [face.a, face.b, face.c].map((index) => {
        const local = new THREE.Vector3().fromBufferAttribute(positions, index);
        return object.localToWorld(local).toArray() as Vec3;
      }) as [Vec3, Vec3, Vec3];

      const threshold = snapThresholdFor(this.camera.position.distanceTo(hit.point));
      snapped = snapToTriangle(point, corners, threshold, targets);
    }

    if (result.kind === "context") {
      return { point: snapped.point, snapType: snapped.type };
    }
    return {
      modelId: result.model.modelId,
      expressId: result.batch.entityIds[face.a],
      point: snapped.point,
      snapType: snapped.type,
    };
  }

  /**
   * The visible scan point under the cursor — the frontmost within a few
   * pixels of it — and how far it is from the camera. Points a section plane
   * has cut away are passed over, as they are not on screen.
   */
  private pickPointCloud(offsetX: number, offsetY: number): { point: Vec3; distance: number } | null {
    if (this.pointClouds.size === 0) return null;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.height === 0) return null;
    this.raycaster.setFromCamera(
      new THREE.Vector2((offsetX / rect.width) * 2 - 1, -(offsetY / rect.height) * 2 + 1),
      this.camera,
    );
    const ray = this.raycaster.ray;

    // World metres per CSS pixel at a distance along the ray.
    const camera = this.camera;
    const metresPerPixel = (distance: number) =>
      camera instanceof THREE.PerspectiveCamera
        ? (2 * distance * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2)) / rect.height
        : (camera.top - camera.bottom) / camera.zoom / rect.height;

    let best: { point: Vec3; distance: number } | null = null;
    const local = new THREE.Vector3();
    for (const [id, points] of this.pointClouds) {
      if (!points.visible) continue;
      let index = this.pointIndexes.get(id);
      if (!index) {
        index = buildPointIndex(points.geometry.getAttribute("position").array as Float32Array);
        this.pointIndexes.set(id, index);
      }
      points.updateMatrixWorld();
      const inverse = points.matrixWorld.clone().invert();
      const origin = ray.origin.clone().applyMatrix4(inverse);
      const direction = ray.direction.clone().transformDirection(inverse);
      // The cloud's own units are scaled with it (a model in millimetres
      // scales its cloud too); the tolerance is in world metres.
      const scale = points.scale.x || 1;
      // Half the drawn point and a little more: a point is as wide as it is drawn.
      const sizePixels = (points.material as THREE.PointsMaterial).size / this.renderer.getPixelRatio();
      const pixels = Math.max(4, sizePixels / 2 + 2);

      const hit = pickPointOnRay(
        index,
        origin.toArray() as Vec3,
        direction.toArray() as Vec3,
        (t) => (metresPerPixel(t * scale) * pixels) / scale,
        (pointIndex) => {
          local.fromArray(index!.positions, pointIndex * 3).applyMatrix4(points.matrixWorld);
          return !this.isClipped(local);
        },
      );
      if (!hit) continue;
      const world = new THREE.Vector3().fromArray(index.positions, hit.index * 3).applyMatrix4(points.matrixWorld);
      const distance = world.distanceTo(ray.origin);
      if (!best || distance < best.distance) best = { point: world.toArray() as Vec3, distance };
    }
    return best;
  }

  /** Choose the exact visible surface, without measurement snapping or recentering. */
  setOrbitPivotAt(offsetX: number, offsetY: number) {
    const hit = this.pickPoint(offsetX, offsetY, {
      corner: false, edgeMidpoint: false, edge: false,
    });
    // Empty space keeps the last useful pivot (or the fitted view target).
    if (hit) this.orbitPivot.set(hit.point);
  }

  getOrbitPivot(): Vec3 | null {
    return this.orbitPivot.point;
  }

  /** Where a world point lands on the canvas, in CSS pixels. */
  projectPoint(point: Vec3): ScreenPoint {
    const projected = new THREE.Vector3(...point).project(this.camera);
    const rect = this.canvas.getBoundingClientRect();

    return {
      x: ((projected.x + 1) / 2) * rect.width,
      y: ((1 - projected.y) / 2) * rect.height,
      // z outside [-1, 1] means behind the camera or beyond the far plane;
      // without this the label reappears mirrored behind the viewer.
      visible: projected.z >= -1 && projected.z <= 1,
    };
  }

  /** Camera state, for BCF viewpoints and workspace persistence. */
  getCameraState(): ViewerCameraState {
    return {
      position: this.camera.position.toArray() as Vec3,
      target: this.controls.target.toArray() as Vec3,
      projection: this.projection,
      fov:
        this.camera instanceof THREE.PerspectiveCamera
          ? this.camera.fov
          : undefined,
      viewHeight: this.camera instanceof THREE.OrthographicCamera
        ? (this.camera.top - this.camera.bottom) / this.camera.zoom
        : undefined,
    };
  }

  get projection(): CameraProjection {
    return this.camera instanceof THREE.OrthographicCamera
      ? "orthographic"
      : "perspective";
  }

  /**
   * Swap the real three.js camera while keeping the same target and apparent
   * scale. OrbitControls can manage either camera through its `object` field,
   * so its listeners and camera-settled subscriptions remain attached.
   */
  setProjection(projection: CameraProjection) {
    if (projection === this.projection) return;

    const current = this.camera;
    const target = this.controls.target.clone();
    const direction = current.position.clone().sub(target).normalize();
    const distance = Math.max(current.position.distanceTo(target), 0.001);
    const far = current.far;
    const near = current.near;
    let next: ViewerCamera;

    if (projection === "orthographic") {
      const viewHeight = perspectiveViewHeight(distance, this.perspectiveFov);
      const planes = orthographicPlanes(viewHeight, this.aspectRatio);
      next = new THREE.OrthographicCamera(
        planes.left,
        planes.right,
        planes.top,
        planes.bottom,
        near,
        far,
      );
    } else {
      const viewHeight = current instanceof THREE.OrthographicCamera
        ? (current.top - current.bottom) / current.zoom
        : perspectiveViewHeight(distance, this.perspectiveFov);
      const perspectiveDistanceToTarget = perspectiveDistance(
        viewHeight,
        this.perspectiveFov,
      );
      next = new THREE.PerspectiveCamera(
        this.perspectiveFov,
        this.aspectRatio,
        near,
        far,
      );
      next.position
        .copy(target)
        .addScaledVector(direction, perspectiveDistanceToTarget);
    }

    if (projection === "orthographic") next.position.copy(current.position);
    next.up.copy(current.up);
    next.quaternion.copy(current.quaternion);
    next.updateProjectionMatrix();

    this.camera = next;
    this.controls.object = next;
    this.orbitPivot.update();
    for (const listener of this.projectionListeners) listener(projection);
  }

  onProjectionChange(
    listener: (projection: CameraProjection) => void,
  ): () => void {
    this.projectionListeners.add(listener);
    return () => this.projectionListeners.delete(listener);
  }

  /** Live orbit angles used by the orientation cube. */
  onCameraRotationChange(
    listener: (rotation: { azimuth: number; elevation: number }) => void,
  ): () => void {
    this.cameraRotationListeners.add(listener);
    listener(this.cameraRotation());
    return () => this.cameraRotationListeners.delete(listener);
  }

  private cameraRotation() {
    return {
      azimuth: (this.controls.getAzimuthalAngle() * 180) / Math.PI,
      elevation: 90 - (this.controls.getPolarAngle() * 180) / Math.PI,
    };
  }

  private notifyCameraRotation = () => {
    const rotation = this.cameraRotation();
    for (const listener of this.cameraRotationListeners) listener(rotation);
  };

  /** Orbit by cube-drag deltas expressed in degrees. */
  orbit(deltaX: number, deltaY: number) {
    this.leavePanorama();
    this.controls.rotateLeft((deltaX * Math.PI) / 180);
    this.controls.rotateUp((deltaY * Math.PI) / 180);
    this.orbitPivot.update();
  }

  private onWheel = (event: WheelEvent) => {
    if (event.target !== this.canvas || !this.controls.enabled || !this.controls.enableZoom) return;
    const factor = wheelZoomFactor(event, this.controls.zoomSpeed);
    if (factor === 1) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const rect = this.canvas.getBoundingClientRect();
    this.zoomAtCursor(event.clientX - rect.left, event.clientY - rect.top, factor);
  };

  /**
   * Turn WASD movement on or off. Off while something else owns the view, as
   * a sketch does: its marks belong to the view they were drawn on.
   */
  setKeyboardNavigation(enabled: boolean) {
    this.flyEnabled = enabled;
    if (!enabled) this.stopFlying();
  }

  private onFlyKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Shift") this.flyFast = true;
    const key = flyKeyFor(event);
    if (!key || !this.flyEnabled || event.defaultPrevented || keyBelongsToTarget(event.target)) return;
    // The view is the panorama's or a section drag's while the controls are off.
    if (!this.controls.enabled || this.panorama) return;
    // Nothing loaded, nothing to move through.
    if (!this.canvas.isConnected || this.canvas.clientWidth === 0) return;
    event.preventDefault();
    this.flyFast = event.shiftKey;
    if (this.flyKeys.size === 0) {
      this.flyLast = null;
      this.orbitPivot.set(null);
      this.controls.dispatchEvent({ type: "start" });
    }
    this.flyKeys.add(key);
  };

  private onFlyKeyUp = (event: KeyboardEvent) => {
    if (event.key === "Shift") this.flyFast = false;
    // By code alone: Shift or Ctrl pressed since must not leave the key held.
    const key = flyKeyFor({ code: event.code, ctrlKey: false, altKey: false, metaKey: false });
    if (!key || !this.flyKeys.has(key)) return;
    this.flyKeys.delete(key);
    if (this.flyKeys.size === 0) this.endFlying();
  };

  private stopFlying = () => {
    this.flyFast = false;
    if (this.flyKeys.size === 0) return;
    this.flyKeys.clear();
    this.endFlying();
  };

  private endFlying() {
    this.flyLast = null;
    // `end` is what the basemap, the globe and a sketch wait for to re-read the camera.
    this.controls.dispatchEvent({ type: "end" });
  }

  /** One frame's movement for the keys held, by the time since the last. */
  private flyFrame() {
    if (this.flyKeys.size === 0) return;
    if (!this.controls.enabled || this.panorama) {
      this.stopFlying();
      return;
    }
    const now = performance.now();
    // At most a tenth of a second: a frame after a stall must not jump.
    const seconds = this.flyLast === null ? 1 / 60 : Math.min((now - this.flyLast) / 1000, 0.1);
    this.flyLast = now;
    const camera = this.camera;
    const target = this.controls.target;

    if (camera instanceof THREE.OrthographicCamera) {
      // An orthographic view looks the same from any distance: forward and
      // back zoom instead.
      const along = (this.flyKeys.has("forward") ? 1 : 0) - (this.flyKeys.has("back") ? 1 : 0);
      if (along !== 0) {
        const rate = Math.exp(along * seconds * (this.flyFast ? 3 : 1) * 1.2);
        camera.zoom = Math.min(Math.max(camera.zoom * rate, this.controls.minZoom), this.controls.maxZoom);
        camera.updateProjectionMatrix();
      }
    }

    const forward = camera.getWorldDirection(new THREE.Vector3());
    const keys = new Set(this.flyKeys);
    if (camera instanceof THREE.OrthographicCamera) {
      keys.delete("forward");
      keys.delete("back");
    }
    const distance = camera instanceof THREE.OrthographicCamera
      ? this.worldPerPixelAt(target) * Math.max(this.canvas.clientHeight, 1)
      : camera.position.distanceTo(target);
    const step = flyStep(keys, forward.toArray() as Vec3, flySpeed(distance, this.flyFast), seconds);
    camera.position.x += step[0];
    camera.position.y += step[1];
    camera.position.z += step[2];
    target.x += step[0];
    target.y += step[1];
    target.z += step[2];
    camera.updateMatrixWorld();
    // `orbitPivot.update` in the same frame emits `change`.
  }

  /** The last wheel's anchor: picked once per gesture, not once per event. */
  private wheelAnchor: { x: number; y: number; at: number; point: THREE.Vector3 } | null = null;

  /**
   * Zoom by `factor` (the camera's distance is multiplied by it) about the
   * point under (`offsetX`, `offsetY`), which stays where it is on screen
   * (`cursor-zoom.ts`). In perspective that point is the surface under the
   * cursor — model, context or scan — or, over empty space, the point on the
   * cursor's ray as deep as the orbit target; the camera slows as it nears it
   * and never passes through it. In orthographic, the scale changes and the
   * view slides so the cursor's point stays put.
   */
  zoomAtCursor(offsetX: number, offsetY: number, factor: number) {
    if (!(factor > 0) || factor === 1) return;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const ndc = new THREE.Vector2((offsetX / rect.width) * 2 - 1, -(offsetY / rect.height) * 2 + 1);
    const camera = this.camera;
    const target = this.controls.target;

    if (camera instanceof THREE.OrthographicCamera) {
      const before = new THREE.Vector3(ndc.x, ndc.y, 0).unproject(camera);
      camera.zoom = Math.min(Math.max(camera.zoom / factor, this.controls.minZoom), this.controls.maxZoom);
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld();
      const shift = before.sub(new THREE.Vector3(ndc.x, ndc.y, 0).unproject(camera));
      camera.position.add(shift);
      target.add(shift);
    } else {
      const anchor = this.zoomAnchor(offsetX, offsetY, ndc);
      if (!anchor) return;
      const distance = camera.position.distanceTo(anchor);
      // At the surface already: closer would put it inside the nearest near plane.
      if (factor < 1 && distance * factor < MIN_NEAR * 2) return;
      const scaled = (point: THREE.Vector3) =>
        point.set(...scaleAbout(point.toArray() as Vec3, anchor.toArray() as Vec3, factor));
      scaled(camera.position);
      scaled(target);
      this.followZoom(distance * factor);
    }
    camera.updateMatrixWorld();
    this.controls.dispatchEvent({ type: "start" });
    // Emits `change`, so the cube, the basemap and the globe follow.
    this.orbitPivot.update();
    this.controls.dispatchEvent({ type: "end" });
  }

  private zoomAnchor(offsetX: number, offsetY: number, ndc: THREE.Vector2): THREE.Vector3 | null {
    const now = performance.now();
    const last = this.wheelAnchor;
    // Scaling about the anchor keeps it under the cursor, so while the cursor
    // stays put the next wheel event zooms about the same point unpicked.
    if (last && Math.abs(last.x - offsetX) <= 2 && Math.abs(last.y - offsetY) <= 2 && now - last.at < 400) {
      last.at = now;
      return last.point;
    }
    const hit = this.pickPoint(offsetX, offsetY, { corner: false, edgeMidpoint: false, edge: false });
    let point: THREE.Vector3 | null = hit ? new THREE.Vector3(...hit.point) : null;
    if (!point) {
      const ray = new THREE.Vector3(ndc.x, ndc.y, 0.5).unproject(this.camera).sub(this.camera.position).normalize();
      const forward = this.camera.getWorldDirection(new THREE.Vector3());
      const fallback = anchorAtTargetDepth(
        this.camera.position.toArray() as Vec3,
        ray.toArray() as Vec3,
        forward.toArray() as Vec3,
        this.controls.target.toArray() as Vec3,
      );
      point = fallback ? new THREE.Vector3(...fallback) : this.controls.target.clone();
    }
    this.wheelAnchor = { x: offsetX, y: offsetY, at: now, point };
    return point;
  }

  /**
   * Bring the perspective near plane in, or back out, to suit a camera
   * `distance` from what it zoomed to (`nearForDistance`). Fixed at the fit, it
   * held both zooms `2 × near` short of the surface: a metre on a model a few
   * kilometres long, too far to see a rail clip.
   */
  private followZoom(distance: number) {
    const camera = this.camera;
    if (!(camera instanceof THREE.PerspectiveCamera)) return;
    const near = nearForDistance(distance, this.modelNear);
    if (near === camera.near) return;
    camera.near = near;
    camera.updateProjectionMatrix();
  }

  /**
   * The drawn model vertex inside `bounds` (normalised device coordinates)
   * nearest `centre`, in world space; null when the window holds none. What a
   * zoom window was drawn round when nothing is under its middle — a thin
   * alignment, a rail from far off — whose depth the zoom then goes to.
   * Hidden elements are not in a batch's index, ghosted ones are in their own
   * mesh, and a vertex a section plane has cut away does not count.
   */
  private nearestDrawnInWindow(bounds: WindowBounds, centre: { x: number; y: number }): THREE.Vector3 | null {
    const camera = this.camera;
    camera.updateMatrixWorld();
    const viewProjection = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const toClip = new THREE.Matrix4();
    const vertex = new THREE.Vector3();
    let best: { point: THREE.Vector3; distanceSq: number } | null = null;
    for (const model of this.models.values()) {
      if (!model.group.visible) continue;
      for (const batch of model.batches) {
        const mesh = batch.mesh;
        if (!mesh.visible) continue;
        const geometry = mesh.geometry;
        const positions = geometry.getAttribute("position") as THREE.BufferAttribute;
        const index = geometry.index;
        const total = index ? index.count : positions.count;
        const start = Math.min(geometry.drawRange.start, total);
        const count = Math.min(geometry.drawRange.count, total - start);
        if (count <= 0) continue;
        mesh.updateMatrixWorld();
        toClip.multiplyMatrices(viewProjection, mesh.matrixWorld);
        const found = nearestVertexInWindow(
          positions.array,
          index ? index.array : null,
          start,
          count,
          toClip.elements,
          bounds,
          centre,
          (v) => this.clipPlanes.length === 0 || !this.isClipped(vertex.fromBufferAttribute(positions, v).applyMatrix4(mesh.matrixWorld)),
        );
        if (found && (!best || found.distanceSq < best.distanceSq)) {
          best = {
            point: new THREE.Vector3().fromBufferAttribute(positions, found.vertex).applyMatrix4(mesh.matrixWorld),
            distanceSq: found.distanceSq,
          };
        }
      }
    }
    return best?.point ?? null;
  }

  /**
   * Zoom so the rectangle between `a` and `b` (client coordinates, as a
   * pointer event gives them) fills the view: `zoom-window.ts`. The camera
   * keeps its direction; the orbit target becomes the surface under the
   * rectangle's middle (or, over empty space, the point there as deep as the
   * old target). False when the drag was too small to zoom to.
   */
  zoomToWindow(a: WindowCorner, b: WindowCorner): boolean {
    const rect = this.canvas.getBoundingClientRect();
    const zoom = zoomWindow(
      { x: a.x - rect.left, y: a.y - rect.top },
      { x: b.x - rect.left, y: b.y - rect.top },
      rect.width,
      rect.height,
    );
    if (!zoom) return false;
    this.leavePanorama();
    const camera = this.camera;
    const target = this.controls.target;
    const ndc = new THREE.Vector2(zoom.centre.x, zoom.centre.y);

    if (camera instanceof THREE.OrthographicCamera) {
      // Bring the rectangle's middle to the screen's, then scale.
      const middle = new THREE.Vector3(0, 0, 0).unproject(camera);
      const shift = new THREE.Vector3(ndc.x, ndc.y, 0).unproject(camera).sub(middle);
      camera.position.add(shift);
      target.add(shift);
      camera.zoom = Math.min(Math.max(camera.zoom / zoom.factor, this.controls.minZoom), this.controls.maxZoom);
      camera.updateProjectionMatrix();
    } else {
      const hit = this.pickPoint(zoom.centrePx.x, zoom.centrePx.y, { corner: false, edgeMidpoint: false, edge: false });
      let point: THREE.Vector3 | null = hit ? new THREE.Vector3(...hit.point) : null;
      const forward = camera.getWorldDirection(new THREE.Vector3());
      if (!point) {
        // Nothing under the middle: the point there as deep as what the
        // window was drawn round, or else as deep as the old target.
        const ray = new THREE.Vector3(ndc.x, ndc.y, 0.5).unproject(camera).sub(camera.position).normalize();
        const framed = this.nearestDrawnInWindow(zoom.bounds, zoom.centre);
        const fallback = anchorAtTargetDepth(
          camera.position.toArray() as Vec3,
          ray.toArray() as Vec3,
          forward.toArray() as Vec3,
          (framed ?? target).toArray() as Vec3,
        );
        if (!fallback) return false;
        point = new THREE.Vector3(...fallback);
      }
      const next = windowCameraPosition(
        camera.position.toArray() as Vec3,
        forward.toArray() as Vec3,
        point.toArray() as Vec3,
        zoom.factor,
        MIN_NEAR * 2,
      );
      if (!next) return false;
      camera.position.set(...next);
      target.copy(point);
      this.followZoom(camera.position.distanceTo(point));
    }
    camera.updateMatrixWorld();
    this.orbitPivot.set(null);
    this.controls.dispatchEvent({ type: "start" });
    // Emits `change`, so the cube, the basemap and the globe follow.
    this.orbitPivot.update();
    this.controls.dispatchEvent({ type: "end" });
    return true;
  }

  /** Move to a named building view without changing zoom or orbit target. */
  setStandardView(view: StandardView) {
    this.leavePanorama();
    this.setViewDirection(standardViewDirection(view));
  }

  /**
   * Look from `from` (where the camera stands relative to its target, need not
   * be unit length) without changing zoom or orbit target: the view cube's
   * edges and corners, as well as its faces.
   */
  setViewDirection(from: Vec3) {
    this.leavePanorama();
    const direction = new THREE.Vector3(...from);
    if (direction.lengthSq() === 0) return;
    direction.normalize();
    this.orbitPivot.set(null);
    const distance = Math.max(
      this.camera.position.distanceTo(this.controls.target),
      0.001,
    );

    this.camera.position
      .copy(this.controls.target)
      .addScaledVector(direction, distance);
    this.camera.up.set(
      0,
      Math.abs(direction.y) > 0.999 ? 0 : 1,
      direction.y > 0.999 ? -1 : direction.y < -0.999 ? 1 : 0,
    );
    this.camera.lookAt(this.controls.target);
    this.orbitPivot.update();
    // OrbitControls normally emits `change`, but an exact preset can compare
    // equal to its last internal state. The cube still needs the authoritative
    // camera angles immediately after every face click.
    this.notifyCameraRotation();
  }

  /**
   * Call back once the camera has stopped moving.
   *
   * OrbitControls fires `end` on pointer-up, which covers drag and pinch but
   * not wheel zoom — that emits `change` with no `end` at all. So both are
   * watched and debounced together; re-rendering a basemap on every wheel tick
   * would queue a MapLibre instance per frame.
   */
  onCameraSettled(callback: () => void, quietMs = 350): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(callback, quietMs);
    };

    this.controls.addEventListener("change", schedule);
    this.controls.addEventListener("end", schedule);

    return () => {
      if (timer !== undefined) clearTimeout(timer);
      this.controls.removeEventListener("change", schedule);
      this.controls.removeEventListener("end", schedule);
    };
  }

  /**
   * Show or hide the world behind the model.
   *
   * The globe owns its own canvas and its own WebGL context; this decides
   * whether the model's canvas is transparent enough to see through, keeps the
   * two cameras in step, and opens the frustum far enough to contain a planet.
   */
  setGlobe(globe: Globe | null, origin: WgsPoint | null, northCorrection = 0) {
    this.globe = globe;
    this.applyGlobeSun();
    this.globeOrigin = origin;
    this.globeNorthCorrection = northCorrection;
    globe?.setSectionPlanes(
      this.clipPlanes.map((plane) => ({
        normal: plane.normal.toArray() as Vec3,
        constant: plane.constant,
      })),
    );
    // The proxy stands in for terrain that is no longer drawn; leaving it would
    // punch an invisible hole in the model.
    if (!globe) {
      this.setDepthProxy(null);
      this.setGlobeShadowCatcher(null);
    }

    // An opaque scene background would hide the globe completely, and a
    // permanently transparent one would give BCF snapshots a hole where the sky
    // should be. So it follows the globe rather than being set once.
    this.scene.background = globe
      ? null
      : new THREE.Color(this.backgroundColour);

    // A globe reaches the horizon, and the horizon is thousands of kilometres
    // away. The building-scale far plane would clip it to a disc around the
    // model — and clip any 3D tile set whose root bounding volume is
    // planet-scale before a single tile was requested.
    this.camera.far = globe ? EARTH_SCALE_FAR : this.modelFar;
    this.camera.updateProjectionMatrix();
  }

  /**
   * Roughly how much ground the camera can see, in metres.
   *
   * Used to size the terrain occluder. Approximate on purpose: it decides how
   * far the invisible surface extends, and covering too much costs a few
   * thousand triangles nobody draws, while covering too little lets the model
   * pop through a hill at the edge of the view.
   */
  visibleGroundMetres(): number {
    const across = this.camera instanceof THREE.PerspectiveCamera
      ? 2 *
        this.camera.position.distanceTo(this.controls.target) *
        Math.tan((this.camera.fov * Math.PI) / 360) *
        this.camera.aspect
      : (this.camera.right - this.camera.left) / this.camera.zoom;
    // Floored so a close-up still gets the slope it is standing on, and capped
    // so a zoomed-out view does not ask for a continent.
    return Math.min(Math.max(across * 2, 500), 20_000);
  }

  /**
   * A depth-only surface standing in for the globe's terrain.
   *
   * The globe draws on its own canvas, and the browser composites the two by
   * alpha alone — it has no depth, so the model wins every pixel it draws,
   * including where a hillside is in front of it. Two WebGL contexts cannot
   * share a depth buffer and reading one back per frame would stall the
   * pipeline, so instead a coarse copy of the terrain lives *here*, writes
   * depth, and writes no colour. The model then occludes and is occluded
   * correctly while Cesium still draws the terrain that is actually seen.
   *
   * Invisible by construction: `colorWrite` is off. If this ever becomes
   * visible, something has changed it — it must never paint, or it would cover
   * the globe it is standing in for.
   */
  setDepthProxy(proxy: { positions: Float32Array; indices: Uint32Array } | null) {
    if (this.depthProxy) {
      this.scene.remove(this.depthProxy);
      this.depthProxy.geometry.dispose();
      (this.depthProxy.material as THREE.Material).dispose();
      this.depthProxy = null;
    }
    document.querySelector("[data-depth-proxy]")?.remove();

    if (!proxy || proxy.positions.length === 0) return;

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute(
      "position",
      new THREE.BufferAttribute(proxy.positions, 3),
    );
    geometry.setIndex(new THREE.BufferAttribute(proxy.indices, 1));
    geometry.computeVertexNormals();

    const mesh = new THREE.Mesh(
      geometry,
      new THREE.MeshBasicMaterial({
        colorWrite: false,
        depthWrite: true,
        depthTest: true,
        clippingPlanes: this.clipPlanes,
        // Terrain is a surface, not a solid: seen from below it should still
        // occlude, or a model under an overhang pops through.
        side: THREE.DoubleSide,
      }),
    );
    // First, so everything drawn afterwards tests against it.
    mesh.renderOrder = -1000;

    this.depthProxy = mesh;
    this.scene.add(mesh);

    const marker = this.canvas.parentElement?.appendChild(
      document.createElement("div"),
    );
    if (marker) {
      marker.setAttribute("data-depth-proxy", "true");
      marker.dataset.depthTriangles = String(proxy.indices.length / 3);
      // The height range, so e2e can tell real terrain from a flat plane —
      // a proxy that is accidentally flat occludes nothing and looks fine.
      let low = Infinity;
      let high = -Infinity;
      for (let i = 1; i < proxy.positions.length; i += 3) {
        if (proxy.positions[i] < low) low = proxy.positions[i];
        if (proxy.positions[i] > high) high = proxy.positions[i];
      }
      marker.dataset.depthRelief = `${Math.round(low)}..${Math.round(high)}`;
      marker.style.display = "none";
    }
  }

  /**
   * How much of the globe's surface round the models their shadows can fall
   * on, in metres across, for `setGlobeShadowCatcher`; 0 with no model.
   * The globe's sampling is centred on the anchor (render 0, 0), so the square
   * reaches from there past the farthest model by three times its height above
   * the ground, the length of a shadow with the sun 18° up; lower suns'
   * shadows are cut there. The ground is the depth occluder's, already
   * sampled: a model whose file puts it above the terrain casts from there.
   */
  shadowCatcherMetres(): number {
    const box = new THREE.Box3();
    for (const model of this.models.values()) {
      for (const batch of model.batches) box.expandByObject(batch.mesh);
    }
    if (box.isEmpty()) return 0;
    const out = Math.max(Math.abs(box.min.x), Math.abs(box.max.x), Math.abs(box.min.z), Math.abs(box.max.z));
    const ground = Math.min(box.min.y, this.groundBelow((box.min.x + box.max.x) / 2, (box.min.z + box.max.z) / 2) ?? box.min.y);
    const height = box.max.y - ground;
    return Math.min(Math.max(2 * (out + 3 * height), 100), 1000);
  }

  /** The depth occluder's height at its sample nearest a render-space x, z: the globe's ground there, or null without one. */
  private groundBelow(x: number, z: number): number | null {
    const positions = this.depthProxy?.geometry.getAttribute("position");
    if (!positions) return null;
    let best = Infinity;
    let height: number | null = null;
    for (let index = 0; index < positions.count; index += 1) {
      const distance = (positions.getX(index) - x) ** 2 + (positions.getZ(index) - z) ** 2;
      if (distance < best) {
        best = distance;
        height = positions.getY(index);
      }
    }
    return height;
  }

  /**
   * The globe's surface round the models, finely sampled, for the sun's
   * shadows to fall on: terrain and 3D Tiles are drawn by Cesium on its own
   * canvas, which no light in this scene reaches. It paints only shadow
   * (`createShadowCatcherMaterial`), on this canvas over Cesium's, so a shadow
   * on a hillside or a street of 3D Tiles darkens it where it lands.
   *
   * Like the depth occluder, a sampled copy: shadows land on the copy, so on
   * the walls and roofs of 3D Tiles they are as good as its grid (a metre or
   * two round a small model, up to about ten). It receives through the
   * catcher's sun (`catcherSun`), so the globe's own shadows, which Cesium
   * draws, are not painted again. A lowered copy with the models' footprints
   * cut out casts (`refreshGlobeCasters`).
   */
  setGlobeShadowCatcher(surface: { positions: Float32Array; indices: Uint32Array } | null) {
    if (this.globeShadowCatcher) {
      this.scene.remove(this.globeShadowCatcher);
      this.globeShadowCatcher.geometry.dispose();
      (this.globeShadowCatcher.material as THREE.Material).dispose();
      this.globeShadowCatcher = null;
    }
    document.querySelector("[data-globe-shadow-catcher]")?.remove();
    if (!surface || surface.positions.length === 0) return;

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(surface.positions, 3));
    geometry.setIndex(new THREE.BufferAttribute(surface.indices, 1));
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(geometry, createShadowCatcherMaterial(this.clipPlanes, true));
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    // Before the depth occluder (-1000), which is coarser and could stand in front of it.
    mesh.renderOrder = -1001;
    this.globeShadowCatcher = mesh;
    this.scene.add(mesh);

    const marker = this.canvas.parentElement?.appendChild(document.createElement("div"));
    if (marker) {
      marker.setAttribute("data-globe-shadow-catcher", "true");
      marker.dataset.triangles = String(surface.indices.length / 3);
      marker.style.display = "none";
    }
  }

  /**
   * A CityJSON context model — the neighbours, the terrain, the street.
   *
   * Separate from `setModelGeometry` on purpose. This is not a model under
   * review: it supports read-only metadata inspection but stays outside the
   * spatial tree, validation and federation bounds. Treating it as an IFC
   * model would put someone else's city into the user's IDS results.
   */
  setContextGeometry(
    data: Pick<ContextGeometry, "positions" | "colours" | "featureRanges" | "features" | "edgeMasks" | "raster"> | null,
    offset: Vec3 = [0, 0, 0],
  ) {
    if (this.contextMesh) {
      this.orbitPivot.set(null);
      this.scene.remove(this.contextMesh);
      this.contextMesh.geometry.dispose();
      (this.contextMesh.material as THREE.Material).dispose();
      // The shadow overlay on a map image shares the geometry; only its material is its own.
      for (const child of this.contextMesh.children) {
        if (child instanceof THREE.Mesh) (child.material as THREE.Material).dispose();
      }
      this.contextMesh = null;
    }
    this.contextTexture?.dispose();
    this.contextTexture = null;
    this.contextFeatureRanges = data?.featureRanges ?? [];
    this.contextFeatures = data?.features ?? [];
    this.contextSourceColours = data?.colours ?? null;
    this.contextAppliedColouring = undefined;
    this.contextAppliedLayer = undefined;
    this.contextBaseColours = data?.colours ?? null;
    this.selectedContextFeature = null;
    document.querySelector("[data-context-model]")?.remove();

    if (!data || data.positions.length === 0) return;

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(data.positions, 3));
    geometry.setAttribute("color", new THREE.BufferAttribute(data.colours.slice(), 3));
    geometry.setAttribute("aEdgeMask", new THREE.BufferAttribute(data.edgeMasks ?? new Uint8Array(data.positions.length / 3), 1));
    geometry.computeVertexNormals();

    if (data.raster) {
      geometry.setAttribute("uv", new THREE.BufferAttribute(data.raster.uvs, 2));
      this.contextTexture = new THREE.Texture(data.raster.image);
      this.contextTexture.colorSpace = THREE.SRGBColorSpace;
      this.contextTexture.needsUpdate = true;
    }
    const mesh = new THREE.Mesh(
      geometry,
      this.contextTexture ? new THREE.MeshBasicMaterial({
        map: this.contextTexture, vertexColors: true, transparent: true, alphaTest: 0.01,
        side: THREE.DoubleSide, clippingPlanes: this.clipPlanes,
        polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
      }) : applyIfcLiteMaterialFinish(
        new THREE.MeshStandardMaterial({
          vertexColors: true,
          metalness: 0,
          roughness: 0.9,
          flatShading: true,
          // City models are surface soups rather than closed solids, so a
          // back-face cull leaves holes wherever a winding disagrees.
          side: THREE.DoubleSide,
          clippingPlanes: this.clipPlanes,
        }),
        this.contextEdgeUniforms,
      ),
    );
    mesh.position.set(offset[0], offset[1], offset[2]);
    // Behind the model in the depth sort, so the thing being checked wins.
    mesh.renderOrder = -1;
    // Neighbouring buildings shade the model when the sun's shadows are on,
    // and the model's shadow falls on them and on the ground.
    mesh.castShadow = !this.contextTexture;
    mesh.receiveShadow = true;
    if (this.contextTexture) {
      // A map image is drawn unlit, so no shadow would show on it: an overlay
      // on the same geometry (and so the same filters) paints it on instead.
      const shadow = new THREE.Mesh(geometry, createShadowCatcherMaterial(this.clipPlanes, false));
      shadow.receiveShadow = true;
      shadow.renderOrder = mesh.renderOrder + 1;
      mesh.add(shadow);
    }

    this.contextMesh = mesh;
    this.scene.add(mesh);
    this.setContextAppearance(this.contextAppearance);

    const marker = this.canvas.parentElement?.appendChild(
      document.createElement("div"),
    );
    if (marker) {
      marker.dataset.contextModel = "true";
      marker.dataset.contextTriangles = String(data.positions.length / 9);
      marker.style.display = "none";
    }
  }

  /** Apply the complete context transform without rebuilding geometry or style. */
  setContextPlacement(offset: Vec3, rotationY: number, scale: number) {
    const mesh = this.contextMesh;
    if (!mesh) return;
    if (mesh.position.x === offset[0] && mesh.position.y === offset[1] &&
        mesh.position.z === offset[2] && mesh.rotation.y === rotationY && mesh.scale.x === scale) return;
    this.orbitPivot.set(null);
    mesh.position.set(...offset);
    mesh.rotation.y = rotationY;
    mesh.scale.setScalar(scale);
    mesh.updateMatrixWorld(true);
  }

  /** Filter/recolour in place; selection remains a temporary overlay on this style. */
  setContextAppearance(appearance: ContextAppearance) {
    this.contextAppearance = appearance;
    this.contextEdgeUniforms.uEdgeWidth.value = appearance.edgesOn ? appearance.edgeWidth : 0;
    if (!this.contextMesh || !this.contextSourceColours) return;
    // Width/toggle changes need no geometry or colour-buffer rebuild.
    if (this.contextAppliedColouring === appearance.colouring && this.contextAppliedLayer === appearance.layer) return;
    const previousLayer = this.contextAppliedLayer;
    this.contextAppliedLayer = appearance.layer;
    const previous = this.contextAppliedColouring;
    this.contextAppliedColouring = appearance.colouring;
    if (previousLayer !== appearance.layer || previous?.property !== appearance.colouring?.property || previous?.hiddenValues !== appearance.colouring?.hiddenValues) {
      const geometry = this.contextMesh.geometry;
      const vertexCount = geometry.getAttribute("position").count;
      const visible = contextVisibleIndices(vertexCount, this.contextFeatures, this.contextFeatureRanges, appearance.colouring, appearance.layer);
      let index = geometry.getIndex();
      if (visible || index) {
        // Reuse one GPU index buffer, with capacity for every source triangle.
        // Drawing and raycasting both respect drawRange, including zero faces.
        if (!index) {
          index = new THREE.BufferAttribute(new Uint32Array(vertexCount), 1).setUsage(THREE.DynamicDrawUsage);
          geometry.setIndex(index);
        }
        if (visible) (index.array as Uint32Array).set(visible);
        else for (let i = 0; i < vertexCount; i++) index.array[i] = i;
        index.needsUpdate = true;
        geometry.setDrawRange(0, visible?.length ?? vertexCount);
      }
      if (this.selectedContextFeature !== null && contextFeatureHidden(this.contextFeatures[this.selectedContextFeature], appearance.colouring, appearance.layer)) {
        this.setContextSelection(null);
      }
    }
    // Visibility changes do not alter the source or styled colour buffers.
    if (previous !== undefined && previous?.property === appearance.colouring?.property && previous?.overrides === appearance.colouring?.overrides) return;
    const base = appearance.colouring ? this.contextSourceColours.slice() : this.contextSourceColours;
    if (appearance.colouring) {
      const colouring = appearance.colouring;
      const groups = contextColourGroups(this.contextFeatures, colouring);
      const colours = new Map(groups.map((group) => [group.key, new THREE.Color(group.colour)]));
      for (const range of this.contextFeatureRanges) {
        const feature = this.contextFeatures[range.featureIndex];
        if (!feature) continue;
        const colour = colours.get(contextValueKey(contextPropertyValue(feature, colouring.property)));
        if (!colour) continue;
        const end = (range.firstTriangle + range.triangleCount) * 9;
        for (let i = range.firstTriangle * 9; i < end; i += 3) {
          base[i] = colour.r; base[i + 1] = colour.g; base[i + 2] = colour.b;
        }
      }
    }
    this.contextBaseColours = base;
    const attribute = this.contextMesh.geometry.getAttribute("color") as THREE.BufferAttribute;
    (attribute.array as Float32Array).set(base);
    attribute.needsUpdate = true;
    const selected = this.selectedContextFeature;
    this.selectedContextFeature = null;
    this.setContextSelection(selected);
  }

  /** Highlight all surfaces belonging to the feature without altering source colours. */
  setContextSelection(featureIndex: number | null) {
    if (featureIndex !== null && contextFeatureHidden(this.contextFeatures[featureIndex], this.contextAppearance.colouring, this.contextAppearance.layer)) featureIndex = null;
    if (!this.contextMesh || !this.contextBaseColours || this.selectedContextFeature === featureIndex) return;
    const colours = this.contextMesh.geometry.getAttribute("color") as THREE.BufferAttribute;
    const array = colours.array as Float32Array;
    for (const range of this.contextFeatureRanges) {
      const start = range.firstTriangle * 9, end = start + range.triangleCount * 9;
      if (range.featureIndex === this.selectedContextFeature) array.set(this.contextBaseColours.subarray(start, end), start);
      if (range.featureIndex === featureIndex) {
        for (let i = start; i < end; i += 3) {
          array[i] = SELECTION_COLOUR.r;
          array[i + 1] = SELECTION_COLOUR.g;
          array[i + 2] = SELECTION_COLOUR.b;
        }
      }
    }
    colours.needsUpdate = true;
    this.selectedContextFeature = featureIndex;
  }

  /** Frame the selected GIS feature from above, in its actual scene placement. */
  focusContextFeature(featureIndex: number) {
    const mesh = this.contextMesh;
    if (!mesh) return;
    const positions = mesh.geometry.getAttribute("position");
    const bounds = new THREE.Box3(), point = new THREE.Vector3();
    for (const range of this.contextFeatureRanges) {
      if (range.featureIndex !== featureIndex) continue;
      const end = (range.firstTriangle + range.triangleCount) * 3;
      for (let i = range.firstTriangle * 3; i < end; i++) bounds.expandByPoint(point.fromBufferAttribute(positions, i));
    }
    if (bounds.isEmpty()) return;
    mesh.updateMatrixWorld(true);
    bounds.applyMatrix4(mesh.matrixWorld);
    this.fitToBounds({ min: bounds.min.toArray() as Vec3, max: bounds.max.toArray() as Vec3 }, [0, 1, 0]);
  }

  /**
   * A scanned point cloud, drawn as points.
   *
   * Like the context model this is not a model under review: no expressId, not
   * in the spatial tree, not part of IDS validation or the federation bounds,
   * and not pickable as an element. It is a reference to compare the model
   * against.
   *
   * `positions` are relative to a local origin the caller subtracted in float64
   * (see `lib/pointcloud/decode.ts`) and `offset` is where that origin sits in
   * the scene — the float32 vertex data stays small however far from the world
   * origin the survey is, which is what stops a cloud shimmering as the camera
   * moves.
   */
  addPointCloud(
    id: string,
    cloud: { positions: Float32Array; colours: Uint8Array },
    offset: Vec3,
    size = DEFAULT_POINT_SIZE,
  ) {
    this.removePointCloud(id);

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(cloud.positions, 3));
    geometry.setAttribute("color", new THREE.BufferAttribute(cloud.colours, 3, true));
    geometry.computeBoundingSphere();
    geometry.computeBoundingBox();

    const material = new THREE.PointsMaterial({
      // Pixels, not metres: a cloud has no surface to be a size on, and a
      // world-sized point is invisible from far away and a blob up close.
      size: size * this.renderer.getPixelRatio(),
      sizeAttenuation: false,
      vertexColors: true,
      clippingPlanes: this.clipPlanes,
    });
    const points = new THREE.Points(geometry, material);
    points.position.set(offset[0], offset[1], offset[2]);
    // Behind the model in the depth sort, so the thing being checked wins.
    points.renderOrder = -1;

    this.pointClouds.set(id, points);
    this.scene.add(points);
    this.updatePointCloudMarker();
  }

  removePointCloud(id: string) {
    const points = this.pointClouds.get(id);
    if (!points) return;
    this.orbitPivot.set(null);
    this.scene.remove(points);
    points.geometry.dispose();
    (points.material as THREE.Material).dispose();
    this.pointClouds.delete(id);
    this.pointIndexes.delete(id);
    this.updatePointCloudMarker();
  }

  /** Position, turn and scale a cloud — the same three things a model's group gets. */
  setPointCloudTransform(id: string, offset: Vec3, rotationY = 0, scale = 1) {
    const points = this.pointClouds.get(id);
    if (!points) return;
    points.position.set(offset[0], offset[1], offset[2]);
    points.rotation.y = rotationY;
    points.scale.setScalar(scale);
    points.updateMatrixWorld();
    this.updatePointCloudMarker();
  }

  /**
   * Where a point given in a cloud's own frame (as its decoded `positions` are)
   * is in the scene, following the cloud's placement. Null when there is no
   * such cloud.
   */
  pointCloudToScene(id: string, local: Vec3): Vec3 | null {
    const points = this.pointClouds.get(id);
    if (!points) return null;
    points.updateMatrixWorld();
    return points.localToWorld(new THREE.Vector3(local[0], local[1], local[2])).toArray() as Vec3;
  }

  // -------------------------------------------------------------------------
  // A 360° photograph laid over the model, seen from where it was taken
  // -------------------------------------------------------------------------

  private panorama: {
    mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
    position: THREE.Vector3;
    saved: ViewerCameraState;
    damping: boolean;
  } | null = null;
  private panoramaExitListeners = new Set<() => void>();

  /** What a texture may be on this GPU — `panoramaTexture` sizes the picture to it. */
  get gpuLimits(): { maxTextureSize: number; maxAnisotropy: number } {
    return {
      maxTextureSize: this.renderer.capabilities.maxTextureSize,
      maxAnisotropy: this.renderer.capabilities.getMaxAnisotropy(),
    };
  }

  get panoramaActive(): boolean {
    return this.panorama !== null;
  }

  /**
   * Stand the camera where a photograph was taken and draw the photograph over
   * the scene, `opacity` of the way (0 = the model alone, 1 = the photograph
   * alone). The camera turns in place (`setPanoramaLook`) and the orbit
   * controls are off until `exitPanorama`, which puts the camera back exactly
   * where it was. Calling it again replaces the photograph and keeps that
   * saved camera.
   *
   * The photograph is a unit sphere (`panoramaGeometry`) kept round the camera
   * and drawn after everything, without depth, so it lies over the model as a
   * picture rather than in it. The renderer owns `geometry` and `texture` from
   * here on.
   */
  enterPanorama(args: {
    position: Vec3;
    geometry: THREE.BufferGeometry;
    texture: THREE.Texture;
    opacity: number;
    look: { yaw: number; pitch: number; fov: number };
  }) {
    let saved: ViewerCameraState;
    let damping: boolean;
    if (this.panorama) {
      ({ saved, damping } = this.panorama);
      this.disposePanoramaMesh();
    } else {
      saved = this.getCameraState();
      damping = this.controls.enableDamping;
      // Let any orbit still coasting finish now, not after the camera has moved.
      this.controls.enableDamping = false;
      this.controls.update();
      this.setProjection("perspective");
      this.orbitPivot.set(null);
    }
    this.controls.enabled = false;

    const material = new THREE.MeshBasicMaterial({
      map: args.texture,
      transparent: true,
      opacity: args.opacity,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    const mesh = new THREE.Mesh(args.geometry, material);
    mesh.renderOrder = Number.MAX_SAFE_INTEGER;
    mesh.frustumCulled = false;
    // Never in the way of a pick: what is under the cursor is the model.
    mesh.raycast = () => {};
    this.scene.add(mesh);
    this.panorama = { mesh, position: new THREE.Vector3(...args.position), saved, damping };
    this.setPanoramaLook(args.look);
  }

  setPanoramaOpacity(opacity: number) {
    if (this.panorama) this.panorama.mesh.material.opacity = THREE.MathUtils.clamp(opacity, 0, 1);
  }

  /** Turn the camera where it stands: yaw 0 faces −Z and grows turning right. */
  setPanoramaLook(look: { yaw: number; pitch: number; fov: number }) {
    const panorama = this.panorama;
    if (!panorama || !(this.camera instanceof THREE.PerspectiveCamera)) return;
    const cosPitch = Math.cos(look.pitch);
    const direction = new THREE.Vector3(Math.sin(look.yaw) * cosPitch, Math.sin(look.pitch), -Math.cos(look.yaw) * cosPitch);
    this.camera.position.copy(panorama.position);
    // The orbit controls aim the camera at their target every frame, so the
    // target goes where the camera looks, a metre ahead.
    this.controls.target.copy(panorama.position).add(direction);
    this.camera.lookAt(this.controls.target);
    this.camera.fov = look.fov;
    this.camera.updateProjectionMatrix();
    this.notifyCameraRotation();
  }

  /** Put the camera back where it was before `enterPanorama`. */
  exitPanorama() {
    const panorama = this.panorama;
    if (!panorama) return;
    this.disposePanoramaMesh();
    this.panorama = null;
    this.controls.enabled = true;
    this.controls.enableDamping = panorama.damping;
    this.setCameraState(panorama.saved);
    this.controls.update();
  }

  /** Called when something else takes the camera (a viewpoint, a fit, the view cube). */
  onPanoramaExit(listener: () => void): () => void {
    this.panoramaExitListeners.add(listener);
    return () => this.panoramaExitListeners.delete(listener);
  }

  /**
   * Another part of the viewer is moving the camera: the photograph is left,
   * with the camera restored first so that move starts from the view the user
   * knows, and whoever showed the photograph is told.
   */
  private leavePanorama() {
    if (!this.panorama) return;
    this.exitPanorama();
    for (const listener of this.panoramaExitListeners) listener();
  }

  private disposePanoramaMesh() {
    const mesh = this.panorama?.mesh;
    if (!mesh) return;
    this.scene.remove(mesh);
    mesh.geometry.dispose();
    mesh.material.map?.dispose();
    mesh.material.dispose();
  }

  /** Keep the photograph round the camera, inside the clipping range. */
  private updatePanorama() {
    const panorama = this.panorama;
    if (!panorama) return;
    const { mesh } = panorama;
    mesh.position.copy(this.camera.position);
    mesh.scale.setScalar(THREE.MathUtils.clamp(Math.sqrt(this.camera.near * this.camera.far), this.camera.near * 4, this.camera.far * 0.5));
  }

  setPointCloudVisible(id: string, visible: boolean) {
    const points = this.pointClouds.get(id);
    if (points) points.visible = visible;
    this.updatePointCloudMarker();
  }

  setPointCloudSize(id: string, size: number) {
    const points = this.pointClouds.get(id);
    if (points) {
      (points.material as THREE.PointsMaterial).size = size * this.renderer.getPixelRatio();
    }
  }

  /** Edge shading (eye-dome lighting) for every cloud. */
  setPointCloudEdgeShading(enabled: boolean) {
    this.pointEdlEnabled = enabled;
    this.updatePointCloudMarker();
  }

  setPointCloudColours(id: string, colours: Uint8Array) {
    const points = this.pointClouds.get(id);
    if (!points) return;
    points.geometry.setAttribute("color", new THREE.BufferAttribute(colours, 3, true));
  }

  /**
   * A cloud's extent in the scene, for framing it — or, with no id, the extent
   * of every visible one.
   */
  getPointCloudBounds(id?: string): { min: Vec3; max: Vec3 } | null {
    const box = new THREE.Box3();
    for (const [key, points] of this.pointClouds) {
      if (id === undefined ? !points.visible : key !== id) continue;
      if (!points.geometry.boundingBox) continue;
      points.updateMatrixWorld();
      box.union(points.geometry.boundingBox.clone().applyMatrix4(points.matrixWorld));
    }
    if (box.isEmpty()) return null;
    return { min: box.min.toArray() as Vec3, max: box.max.toArray() as Vec3 };
  }

  /** The context model's extent in the scene, or null with none loaded. */
  getContextBounds(): { min: Vec3; max: Vec3 } | null {
    const mesh = this.contextMesh;
    if (!mesh || !mesh.visible) return null;
    const geometry = mesh.geometry;
    const index = geometry.getIndex();
    const box = new THREE.Box3();
    if (index) {
      const positions = geometry.getAttribute("position");
      const point = new THREE.Vector3();
      for (let i = 0; i < geometry.drawRange.count; i++) box.expandByPoint(point.fromBufferAttribute(positions, index.getX(i)));
    } else {
      if (!geometry.boundingBox) geometry.computeBoundingBox();
      box.copy(geometry.boundingBox!);
    }
    if (box.isEmpty()) return null;
    mesh.updateMatrixWorld();
    box.applyMatrix4(mesh.matrixWorld);
    return { min: box.min.toArray() as Vec3, max: box.max.toArray() as Vec3 };
  }

  /** What the scene holds, as an attribute — assertable rather than inferred. */
  private updatePointCloudMarker() {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    let marker = parent.querySelector<HTMLElement>("[data-point-clouds]");
    if (this.pointClouds.size === 0) {
      marker?.remove();
      return;
    }
    if (!marker) {
      marker = parent.appendChild(document.createElement("div"));
      marker.style.display = "none";
    }
    let total = 0;
    let visible = 0;
    const extent = new THREE.Box3();
    for (const points of this.pointClouds.values()) {
      const count = points.geometry.getAttribute("position").count;
      total += count;
      if (points.visible) visible += count;
      if (points.geometry.boundingBox) {
        points.updateMatrixWorld();
        extent.union(points.geometry.boundingBox.clone().applyMatrix4(points.matrixWorld));
      }
    }
    // Where the cloud actually is in the scene — a cloud placed in the wrong
    // frame is entirely visible to the renderer and nowhere near the model.
    marker.dataset.pointBounds = extent.isEmpty()
      ? ""
      : [...extent.min.toArray(), ...extent.max.toArray()].map((value) => value.toFixed(2)).join(",");
    marker.dataset.pointClouds = String(this.pointClouds.size);
    marker.dataset.pointCount = String(total);
    marker.dataset.pointsVisible = String(visible);
    marker.dataset.pointEdgeShading = String(this.pointEdlEnabled);
  }

  /**
   * The viewport backdrop.
   *
   * A WebGL canvas clears to its own colour and cannot inherit the page's, so
   * without this the viewport is black in both themes. Setting
   * `scene.background` rather than making the canvas transparent keeps BCF
   * snapshots on the same backdrop — `preserveDrawingBuffer` with an alpha
   * canvas would produce PNGs with a transparent hole where the sky should be.
   */
  setBackgroundColor(colour: string) {
    // Remembered, because the globe takes the background away and putting it
    // back has to restore the theme's colour rather than a default.
    this.backgroundColour = colour;
    if (!this.globe) this.scene.background = new THREE.Color(colour);
    const dark = isDark(colour);
    for (const model of this.models.values()) {
      model.annotations?.setDark(dark);
      model.grids?.setDark(dark);
    }
  }

  /**
   * Viewport width ÷ height. Required on every BCF camera, and the renderer is
   * the only thing that knows the canvas' laid-out size.
   */
  get aspectRatio(): number {
    const rect = this.canvas.getBoundingClientRect();
    return rect.height > 0 ? rect.width / rect.height : 16 / 9;
  }

  setCameraState(state: ViewerCameraState) {
    this.leavePanorama();
    this.orbitPivot.set(null);
    if (state.projection) this.setProjection(state.projection);
    this.camera.position.set(...state.position);
    this.controls.target.set(...state.target);
    if (state.fov && this.camera instanceof THREE.PerspectiveCamera) {
      this.perspectiveFov = state.fov;
      this.camera.fov = state.fov;
    }
    if (
      state.viewHeight &&
      state.viewHeight > 0 &&
      this.camera instanceof THREE.OrthographicCamera
    ) {
      const planes = orthographicPlanes(state.viewHeight, this.aspectRatio);
      this.camera.left = planes.left;
      this.camera.right = planes.right;
      this.camera.top = planes.top;
      this.camera.bottom = planes.bottom;
      this.camera.zoom = 1;
    }
    this.camera.updateProjectionMatrix();
    this.orbitPivot.update();
  }

  /**
   * Apply the enabled section planes.
   *
   * The `clipPlanes` array is shared by reference with every material, so it is
   * mutated in place — replacing it would leave existing batches clipping
   * against the old array.
   */
  setSectionPlanes(
    planes: SectionPlane[],
    bounds: { min: Vec3; max: Vec3 } | null = null,
  ) {
    this.clipPlanes.length = 0;
    for (const plane of planes) {
      if (!plane.enabled) continue;
      const { normal, constant } = toClipPlane(plane);
      this.clipPlanes.push(
        new THREE.Plane(new THREE.Vector3(...normal), constant),
      );
    }
    this.renderer.localClippingEnabled = this.clipPlanes.length > 0;
    this.globe?.setSectionPlanes(
      this.clipPlanes.map((plane) => ({
        normal: plane.normal.toArray() as Vec3,
        constant: plane.constant,
      })),
    );
    this.sectionPlaneState = new Map(
      planes.map((plane) => [plane.id, { ...plane }]),
    );
    this.sectionBounds = bounds;
    this.rebuildSectionGizmos(planes, bounds);
    this.sectionCapPlanes = planes.map((plane) => ({ ...plane }));
    if (this.sectionCapStyle.enabled && planes.some((plane) => plane.enabled)) {
      this.sectionCapsDirty = true;
    } else {
      this.sectionCapsDirty = false;
      this.clearSectionCaps();
    }
    this.applySectionCapVisibility();
  }

  /**
   * Change the cut fill's own settings — on/off and which hatch pattern —
   * without touching the planes themselves. Each cap owns its own material
   * (see `createCapFillMaterial`), so this updates all of them.
   */
  setSectionCapStyle(style: SectionCapStyle) {
    const wasEnabled = this.sectionCapStyle.enabled;
    this.sectionCapStyle = style;
    for (const mesh of this.sectionCaps) {
      const material = mesh.material as THREE.MeshBasicMaterial;
      material.color.set(style.fillColour);
      const shader = material.userData.shader as
        | {
            uniforms: {
              uPattern: { value: number };
              uLineColor: { value: THREE.Color };
              uSpacing: { value: number };
              uLineWidth: { value: number };
            };
          }
        | undefined;
      if (shader) {
        shader.uniforms.uPattern.value = HATCH_PATTERNS.indexOf(style.pattern);
        shader.uniforms.uLineColor.value.set(style.hatchColour);
        shader.uniforms.uSpacing.value = style.hatchSpacing;
        shader.uniforms.uLineWidth.value = style.hatchWidth;
      }
    }
    const pixelRatio = this.renderer.getPixelRatio();
    for (const border of this.sectionCapBorders) {
      const material = border.material as LineMaterial;
      material.color.set(style.borderColour);
      material.linewidth = style.borderWidth * pixelRatio;
      border.visible = style.borderWidth > 0 && border.userData.hasSegments === true;
    }
    // Nothing is computed while the fill is off, so switching it on is a build.
    if (style.enabled && !wasEnabled) this.markSectionCapsDirty(true);
    this.applySectionCapVisibility();
  }

  private markSectionCapsDirty(immediate = false) {
    if (!this.sectionCapStyle.enabled || this.sectionCapPlanes.length === 0) return;
    this.sectionCapsDirty = true;
    if (immediate) this.lastCapBuildAt = 0;
    this.applySectionCapVisibility();
  }

  /** A stale fill is hidden when rebuilding is slow, rather than left lying about the cut. */
  private applySectionCapVisibility() {
    const show =
      this.sectionCapStyle.enabled &&
      !(this.sectionCapsDirty && this.lastCapBuildMs > SECTION_CAP_SLOW_BUILD_MS);
    this.sectionCapGroup.visible = show;
  }

  /**
   * Rebuild the cut regions if the planes or geometry moved since last time.
   * Throttled by how long the previous build took, so a big model is rebuilt
   * a few times a second during a drag instead of on every frame.
   */
  private flushSectionCaps(force = false) {
    if (!this.sectionCapsDirty) return;
    if (!this.sectionCapStyle.enabled) return;
    const now = performance.now();
    if (!force && now - this.lastCapBuildAt < this.lastCapBuildMs * 1.5) return;
    this.rebuildSectionCaps();
  }

  private clearSectionCaps() {
    for (const mesh of this.sectionCaps) {
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
    for (const border of this.sectionCapBorders) {
      border.geometry.dispose();
      (border.material as THREE.Material).dispose();
    }
    this.sectionCapGroup.clear();
    this.sectionCaps = [];
    this.sectionCapBorders = [];
  }

  private updateCapBorderResolution() {
    if (this.sectionCapBorders.length === 0) return;
    const size = this.renderer.getDrawingBufferSize(new THREE.Vector2());
    for (const border of this.sectionCapBorders) {
      (border.material as LineMaterial).resolution.copy(size);
    }
  }

  /**
   * Slice every visible solid against each enabled plane and build, per
   * plane, a triangulated fill and an outline — see the "Section cap fill"
   * comment above for why this is computed on the CPU. The geometry lives in
   * the plane's own frame (z = 0, same transform as the gizmo's surface), so
   * the hatch shader's `position.xy` is plane-local.
   */
  private rebuildSectionCaps() {
    const started = performance.now();
    this.clearSectionCaps();
    this.sectionCapsDirty = false;

    const planes = this.sectionCapPlanes.filter((plane) => plane.enabled);
    const bounds = this.sectionBounds;
    if (planes.length > 0) {
      const size = this.renderer.getDrawingBufferSize(new THREE.Vector2());
      const pixelRatio = this.renderer.getPixelRatio();
      const one = new THREE.Vector3(1, 1, 1);

      // Glass is cut like anything else: a pane modelled as a thin solid gets a
      // thin hatched strip, and one modelled as an open sheet yields only a
      // line, so no area is ever filled in front of the glazing.
      const sources: Array<{ group: THREE.Group; batches: Batch[] }> = [];
      for (const model of this.models.values()) {
        if (!model.group.visible) continue;
        model.group.updateWorldMatrix(true, false);
        sources.push({
          group: model.group,
          batches: model.batches,
        });
      }

      planes.forEach((plane, i) => {
        const centre = new THREE.Vector3(...sectionPlaneCentre(bounds, plane));
        const direction = new THREE.Vector3(...sectionDirection(plane));
        const quaternion = new THREE.Quaternion().setFromUnitVectors(
          new THREE.Vector3(0, 0, 1),
          direction,
        );
        const capInverse = new THREE.Matrix4()
          .compose(centre, quaternion, one)
          .invert();

        const m = new THREE.Matrix4();
        let result: ReturnType<typeof cutRegions> = { regions: [], loops: [], lines: [] };
        for (const source of sources) {
          m.multiplyMatrices(capInverse, source.group.matrixWorld);
          const cut = cutRegions(
            source.batches.map((batch) => ({
              positions: batch.geometry.getAttribute("position").array,
              indices: batch.geometry.index!.array,
              entityIds: batch.entityIds,
              scope: source.group.uuid,
              keepOpen: batch.fillMaterial.transparent,
            })),
            m.elements,
          );
          result = {
            regions: result.regions.concat(cut.regions),
            loops: result.loops.concat(cut.loops),
            lines: result.lines.concat(cut.lines),
          };
        }

        const positions: number[] = [];
        const indices: number[] = [];
        for (const region of result.regions) {
          const contour = region.outer.map(([x, y]) => new THREE.Vector2(x, y));
          const holes = region.holes.map((hole) =>
            hole.map(([x, y]) => new THREE.Vector2(x, y)),
          );
          const base = positions.length / 3;
          for (const point of [...contour, ...holes.flat()]) {
            positions.push(point.x, point.y, 0);
          }
          for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(contour, holes)) {
            indices.push(base + a, base + b, base + c);
          }
        }

        const fillGeometry = new THREE.BufferGeometry();
        fillGeometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
        fillGeometry.setIndex(indices);

        // Every *other* enabled plane bounds this cap, never its own — that
        // would cut it to nothing. `this.clipPlanes` is built from the same
        // filtered, ordered list (see `setSectionPlanes`).
        const siblings = this.clipPlanes.filter((_, j) => j !== i);

        const material = createCapFillMaterial(() => this.sectionCapStyle);
        material.clippingPlanes = siblings;
        const fill = new THREE.Mesh(fillGeometry, material);
        fill.position.copy(centre);
        fill.quaternion.copy(quaternion);
        fill.renderOrder = 900;
        fill.frustumCulled = false;
        this.sectionCapGroup.add(fill);
        this.sectionCaps.push(fill);

        const segments: number[] = [];
        for (const loop of result.loops) {
          for (let k = 0; k < loop.length; k++) {
            const [ax, ay] = loop[k];
            const [bx, by] = loop[(k + 1) % loop.length];
            segments.push(ax, ay, 0, bx, by, 0);
          }
        }
        for (const [[ax, ay], [bx, by]] of result.lines) {
          segments.push(ax, ay, 0, bx, by, 0);
        }
        const borderGeometry = new LineSegmentsGeometry();
        if (segments.length > 0) borderGeometry.setPositions(segments);
        const borderMaterial = new LineMaterial({
          color: this.sectionCapStyle.borderColour,
          linewidth: this.sectionCapStyle.borderWidth * pixelRatio,
          worldUnits: false,
        });
        borderMaterial.clippingPlanes = siblings;
        borderMaterial.resolution.copy(size);
        const border = new LineSegments2(borderGeometry, borderMaterial);
        border.position.copy(centre);
        border.quaternion.copy(quaternion);
        border.renderOrder = 901;
        border.frustumCulled = false;
        border.userData.hasSegments = segments.length > 0;
        border.visible = segments.length > 0 && this.sectionCapStyle.borderWidth > 0;
        this.sectionCapGroup.add(border);
        this.sectionCapBorders.push(border);
      });
    }

    this.lastCapBuildAt = performance.now();
    this.lastCapBuildMs = this.lastCapBuildAt - started;
    this.applySectionCapVisibility();
  }

  /** Draw the cut itself plus screen-sized translation and yaw handles. */
  private rebuildSectionGizmos(
    planes: SectionPlane[],
    bounds: { min: Vec3; max: Vec3 } | null,
  ) {
    disposeObject(this.sectionGizmoGroup);
    this.sectionGizmoTargets = [];

    const diagonal = bounds
      ? Math.hypot(
          bounds.max[0] - bounds.min[0],
          bounds.max[1] - bounds.min[1],
          bounds.max[2] - bounds.min[2],
        )
      : 10;
    const planeSize = Math.max(diagonal * 0.65, 1);

    for (const plane of planes) {
      if (!plane.enabled) continue;
      const centre = new THREE.Vector3(...sectionPlaneCentre(bounds, plane));
      const direction = new THREE.Vector3(...sectionDirection(plane));
      const root = new THREE.Group();
      root.position.copy(centre);
      root.userData.sectionPlaneId = plane.id;

      const surface = new THREE.Mesh(
        new THREE.PlaneGeometry(planeSize, planeSize),
        new THREE.MeshBasicMaterial({
          color: SECTION_MOVE_COLOUR,
          transparent: true,
          opacity: 0.055,
          depthTest: false,
          depthWrite: false,
          side: THREE.DoubleSide,
        }),
      );
      surface.quaternion.setFromUnitVectors(
        new THREE.Vector3(0, 0, 1),
        direction,
      );
      surface.renderOrder = 995;
      root.add(surface);

      const outline = new THREE.LineSegments(
        new THREE.EdgesGeometry(surface.geometry),
        new THREE.LineBasicMaterial({
          color: SECTION_MOVE_COLOUR,
          transparent: true,
          opacity: 0.55,
          depthTest: false,
        }),
      );
      outline.quaternion.copy(surface.quaternion);
      outline.renderOrder = 996;
      root.add(outline);

      const move = new THREE.Group();
      move.userData.sectionHandleScale = true;
      move.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), direction);
      const moveMaterial = new THREE.MeshBasicMaterial({
        color: SECTION_MOVE_COLOUR,
        depthTest: false,
        depthWrite: false,
      });
      const shaft = new THREE.Mesh(
        new THREE.CylinderGeometry(0.035, 0.035, 0.8, 12),
        moveMaterial,
      );
      shaft.position.y = 0.4;
      const head = new THREE.Mesh(
        new THREE.ConeGeometry(0.12, 0.3, 16),
        moveMaterial,
      );
      head.position.y = 0.95;
      head.userData.sectionHandleAnchor = true;
      for (const part of [shaft, head]) {
        part.userData.sectionPlaneId = plane.id;
        part.userData.sectionHandleKind = "translate";
        part.renderOrder = 1001;
        this.sectionGizmoTargets.push(part);
        move.add(part);
      }
      root.add(move);

      if (plane.axis !== "y") {
        const rotate = new THREE.Group();
        rotate.userData.sectionHandleScale = true;
        rotate.rotation.x = Math.PI / 2;
        const ring = new THREE.Mesh(
          new THREE.TorusGeometry(0.78, 0.045, 10, 64),
          new THREE.MeshBasicMaterial({
            color: SECTION_ROTATE_COLOUR,
            depthTest: false,
            depthWrite: false,
          }),
        );
        ring.userData.sectionPlaneId = plane.id;
        ring.userData.sectionHandleKind = "rotate";
        ring.userData.sectionHandleAnchor = true;
        ring.renderOrder = 1000;
        rotate.add(ring);
        root.add(rotate);
        this.sectionGizmoTargets.push(ring);
      }

      this.sectionGizmoGroup.add(root);
    }
    this.updateSectionGizmoScales();
  }

  /** Keep the handles usable at every zoom without scaling the plane surface. */
  private updateSectionGizmoScales() {
    if (this.canvas.clientHeight === 0) return;
    const point = new THREE.Vector3();
    this.sectionGizmoGroup.traverse((child) => {
      if (!child.userData.sectionHandleScale) return;
      child.getWorldPosition(point);
      child.scale.setScalar(this.worldPerPixelAt(point) * 72);
    });
    this.publishSectionGizmoMarkers();
  }

  /**
   * Browser tests cannot inspect a WebGL scene. Publish the first gizmo's
   * projected handle points on the viewer container so a real pointer drag can
   * exercise the same raycast path a person uses.
   */
  private publishSectionGizmoMarkers() {
    const marker = this.canvas.parentElement;
    if (!marker) return;
    marker.dataset.sectionGizmoCount = String(this.sectionGizmoGroup.children.length);
    delete marker.dataset.sectionHandleCentre;
    delete marker.dataset.sectionMoveHandle;
    delete marker.dataset.sectionRotateHandle;
    delete marker.dataset.sectionRotateTarget;

    const root = this.sectionGizmoGroup.children[0];
    if (!root) return;
    this.sectionGizmoGroup.updateMatrixWorld(true);
    const encode = (point: THREE.Vector3) => {
      const screen = this.projectPoint(point.toArray() as Vec3);
      return `${screen.x.toFixed(2)},${screen.y.toFixed(2)}`;
    };
    marker.dataset.sectionHandleCentre = encode(
      root.getWorldPosition(new THREE.Vector3()),
    );

    const move = this.sectionGizmoTargets.find(
      (target) =>
        target.userData.sectionHandleKind === "translate" &&
        target.userData.sectionHandleAnchor,
    );
    if (move) {
      marker.dataset.sectionMoveHandle = encode(
        move.getWorldPosition(new THREE.Vector3()),
      );
    }

    const rotate = this.sectionGizmoTargets.find(
      (target) =>
        target.userData.sectionHandleKind === "rotate" &&
        target.userData.sectionHandleAnchor,
    );
    if (rotate) {
      marker.dataset.sectionRotateHandle = encode(
        rotate.localToWorld(new THREE.Vector3(0, 0.78, 0)),
      );
      marker.dataset.sectionRotateTarget = encode(
        rotate.localToWorld(new THREE.Vector3(-0.78, 0, 0)),
      );
    }
  }

  private worldPerPixelAt(point: THREE.Vector3): number {
    if (this.camera instanceof THREE.PerspectiveCamera) {
      return (
        (2 *
          this.camera.position.distanceTo(point) *
          Math.tan((this.camera.fov * Math.PI) / 360)) /
        Math.max(this.canvas.clientHeight, 1)
      );
    }
    return (
      (this.camera.top - this.camera.bottom) /
      this.camera.zoom /
      Math.max(this.canvas.clientHeight, 1)
    );
  }

  private rayFromCanvas(offsetX: number, offsetY: number) {
    const rect = this.canvas.getBoundingClientRect();
    this.raycaster.setFromCamera(
      new THREE.Vector2(
        (offsetX / rect.width) * 2 - 1,
        -(offsetY / rect.height) * 2 + 1,
      ),
      this.camera,
    );
  }

  private horizontalPointerAngle(
    offsetX: number,
    offsetY: number,
    centre: THREE.Vector3,
  ): number | null {
    this.rayFromCanvas(offsetX, offsetY);
    const hit = this.raycaster.ray.intersectPlane(
      new THREE.Plane(new THREE.Vector3(0, 1, 0), -centre.y),
      new THREE.Vector3(),
    );
    return hit ? Math.atan2(hit.z - centre.z, hit.x - centre.x) : null;
  }

  /** Start dragging a section handle. Coordinates are canvas-relative CSS pixels. */
  beginSectionGizmoDrag(offsetX: number, offsetY: number): boolean {
    if (this.sectionGizmoTargets.length === 0) return false;
    this.sectionGizmoGroup.updateMatrixWorld(true);
    this.rayFromCanvas(offsetX, offsetY);
    const hit = this.raycaster.intersectObjects(this.sectionGizmoTargets, false)[0];
    if (!hit) return false;

    const id = hit.object.userData.sectionPlaneId as string | undefined;
    const kind = hit.object.userData.sectionHandleKind as
      | "translate"
      | "rotate"
      | undefined;
    const plane = id ? this.sectionPlaneState.get(id) : undefined;
    if (!id || !kind || !plane) return false;

    const centre = new THREE.Vector3(
      ...sectionPlaneCentre(this.sectionBounds, plane),
    );
    const direction = new THREE.Vector3(...sectionDirection(plane));
    const distance = this.worldPerPixelAt(centre) * 100;
    const start = this.projectPoint(centre.toArray() as Vec3);
    const along = this.projectPoint(
      centre.clone().addScaledVector(direction, distance).toArray() as Vec3,
    );
    const screenDirection = new THREE.Vector2(
      along.x - start.x,
      along.y - start.y,
    );
    if (screenDirection.lengthSq() < 1e-6) screenDirection.set(1, 0);
    else screenDirection.normalize();

    this.sectionGizmoDrag = {
      id,
      kind,
      plane: { ...plane },
      bounds: this.sectionBounds,
      centre,
      pointerStart: new THREE.Vector2(offsetX, offsetY),
      screenDirection,
      worldPerPixel: this.worldPerPixelAt(centre),
      ringAngleStart:
        kind === "rotate"
          ? this.horizontalPointerAngle(offsetX, offsetY, centre)
          : null,
    };
    this.controls.enabled = false;
    return true;
  }

  /** Update the active section drag and return the store patch to apply. */
  updateSectionGizmoDrag(
    offsetX: number,
    offsetY: number,
  ): SectionGizmoUpdate | null {
    const drag = this.sectionGizmoDrag;
    if (!drag) return null;

    if (drag.kind === "translate") {
      const delta = new THREE.Vector2(offsetX, offsetY)
        .sub(drag.pointerStart)
        .dot(drag.screenDirection);
      const range = sectionRange(
        drag.bounds,
        drag.plane.axis,
        drag.plane.rotation,
      );
      const position = THREE.MathUtils.clamp(
        drag.plane.position + delta * drag.worldPerPixel,
        range.min,
        range.max,
      );
      return { id: drag.id, patch: { position } };
    }

    const angle = this.horizontalPointerAngle(offsetX, offsetY, drag.centre);
    const deltaDegrees =
      angle !== null && drag.ringAngleStart !== null
        ? (-normaliseRadians(angle - drag.ringAngleStart) * 180) / Math.PI
        : (offsetX - drag.pointerStart.x) * 0.5;
    const rotation = normaliseDegrees(drag.plane.rotation + deltaDegrees);
    return {
      id: drag.id,
      patch: rotateSectionPlane(drag.plane, rotation, drag.bounds),
    };
  }

  endSectionGizmoDrag() {
    this.sectionGizmoDrag = null;
    this.controls.enabled = true;
  }

  // -------------------------------------------------------------------------
  // Measurement overlay
  // -------------------------------------------------------------------------

  /**
   * Draw the measurement lines and endpoints.
   *
   * Deliberately unclipped and depth-test-free: a measurement is annotation, not
   * geometry. It must stay readable when the thing it measures is behind another
   * element or has been sectioned away, which is exactly when you want to check it.
   */
  setMeasurements(measurements: Measurement[], pending: Vec3 | null = null) {
    this.scene.remove(this.measurementGroup);
    disposeGroup(this.measurementGroup);
    this.measurementGroup = new THREE.Group();
    this.measurementGroup.renderOrder = 999;

    const points: number[] = [];
    const lines: number[] = [];
    const guides: number[] = [];

    for (const measurement of measurements) {
      lines.push(...measurement.start, ...measurement.end);
      points.push(...measurement.start, ...measurement.end);

      const corner = measurementCorner(measurement);
      if (distance(measurement.start, corner) > NEGLIGIBLE_LEG) {
        guides.push(...measurement.start, ...corner);
      }
      if (distance(corner, measurement.end) > NEGLIGIBLE_LEG) {
        guides.push(...corner, ...measurement.end);
      }
    }
    if (pending) points.push(...pending);

    if (lines.length > 0) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute(
        "position",
        new THREE.Float32BufferAttribute(lines, 3),
      );
      this.measurementGroup.add(
        new THREE.LineSegments(
          geometry,
          new THREE.LineBasicMaterial({
            color: MEASURE_COLOUR,
            depthTest: false,
            transparent: true,
          }),
        ),
      );
    }

    if (guides.length > 0) {
      // The horizontal/vertical decomposition, dashed and faint so it reads
      // as a construction line rather than competing with the measurement
      // itself — `start → corner → end`, i.e. the plan distance then the
      // height, traced as a right angle beside the diagonal it belongs to.
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute(
        "position",
        new THREE.Float32BufferAttribute(guides, 3),
      );
      const guideLines = new THREE.LineSegments(
        geometry,
        new THREE.LineDashedMaterial({
          color: MEASURE_COLOUR,
          depthTest: false,
          transparent: true,
          opacity: 0.55,
          dashSize: 0.08,
          gapSize: 0.05,
        }),
      );
      guideLines.computeLineDistances();
      this.measurementGroup.add(guideLines);
    }

    if (points.length > 0) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute(
        "position",
        new THREE.Float32BufferAttribute(points, 3),
      );
      this.measurementGroup.add(
        new THREE.Points(
          geometry,
          new THREE.PointsMaterial({
            color: MEASURE_COLOUR,
            size: 9,
            sizeAttenuation: false,
            depthTest: false,
            transparent: true,
          }),
        ),
      );
    }

    this.scene.add(this.measurementGroup);
  }

  /** Draw angle measurements: the two rays, an arc between them, and the three clicked points. */
  setAngleMeasurements(measurements: AngleMeasurement[], pending: Vec3[] = []) {
    this.scene.remove(this.angleGroup);
    disposeGroup(this.angleGroup);
    this.angleGroup = new THREE.Group();
    this.angleGroup.renderOrder = 999;

    const rays: number[] = [];
    const arcs: number[] = [];
    const points: number[] = [];

    for (const measurement of measurements) {
      rays.push(...measurement.vertex, ...measurement.a);
      rays.push(...measurement.vertex, ...measurement.c);
      points.push(...measurement.a, ...measurement.vertex, ...measurement.c);
      arcs.push(...angleArcPositions(measurement));
    }

    // A half-finished angle: whatever rays are already fixed are worth
    // showing, the same way a half-finished distance measurement shows its
    // one placed point (`setMeasurements`'s `pending`).
    for (let i = 0; i < pending.length; i += 1) {
      points.push(...pending[i]);
      if (i > 0) rays.push(...pending[i - 1], ...pending[i]);
    }

    if (rays.length > 0) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(rays, 3));
      this.angleGroup.add(
        new THREE.LineSegments(
          geometry,
          new THREE.LineBasicMaterial({ color: ANGLE_COLOUR, depthTest: false, transparent: true }),
        ),
      );
    }

    if (arcs.length > 0) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(arcs, 3));
      this.angleGroup.add(
        new THREE.LineSegments(
          geometry,
          new THREE.LineBasicMaterial({
            color: ANGLE_COLOUR,
            depthTest: false,
            transparent: true,
            opacity: 0.7,
          }),
        ),
      );
    }

    if (points.length > 0) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(points, 3));
      this.angleGroup.add(
        new THREE.Points(
          geometry,
          new THREE.PointsMaterial({
            color: ANGLE_COLOUR,
            size: 9,
            sizeAttenuation: false,
            depthTest: false,
            transparent: true,
          }),
        ),
      );
    }

    this.scene.add(this.angleGroup);
  }

  /**
   * Draw area measurements: an outline with a translucent fill, plus every
   * clicked point for the "points" kind.
   *
   * "Points" fills by fan triangulation from the polygon's first vertex —
   * correct for a convex, planar polygon, and a reasonable approximation
   * otherwise. It exists to answer "is this the region I meant", not to be a
   * precise render of a possibly non-planar click sequence; `polygonArea`
   * (the number that matters) needs no triangulation and is exact
   * regardless. "Face" fills with its own real triangles instead — an exact
   * render, not an approximation, since the flood fill already produced them
   * — and has no clicked points of its own to draw.
   */
  setAreaMeasurements(measurements: AreaMeasurement[], pending: Vec3[] = []) {
    this.scene.remove(this.areaGroup);
    disposeGroup(this.areaGroup);
    this.areaGroup = new THREE.Group();
    this.areaGroup.renderOrder = 999;

    const outline: number[] = [];
    const points: number[] = [];
    const fillMeshes: THREE.BufferGeometry[] = [];

    for (const measurement of measurements) {
      if (measurement.kind === "face") {
        for (const point of facePatchOutline(measurement.triangles)) outline.push(...point);

        const fillPositions: number[] = [];
        for (const [a, b, c] of measurement.triangles) fillPositions.push(...a, ...b, ...c);
        const fillGeometry = new THREE.BufferGeometry();
        fillGeometry.setAttribute("position", new THREE.Float32BufferAttribute(fillPositions, 3));
        fillMeshes.push(fillGeometry);
        continue;
      }

      const vertices = measurement.points;
      for (let i = 0; i < vertices.length; i += 1) {
        outline.push(...vertices[i], ...vertices[(i + 1) % vertices.length]);
        points.push(...vertices[i]);
      }

      const fillPositions: number[] = [];
      for (let i = 1; i < vertices.length - 1; i += 1) {
        fillPositions.push(...vertices[0], ...vertices[i], ...vertices[i + 1]);
      }
      if (fillPositions.length > 0) {
        const fillGeometry = new THREE.BufferGeometry();
        fillGeometry.setAttribute("position", new THREE.Float32BufferAttribute(fillPositions, 3));
        fillMeshes.push(fillGeometry);
      }
    }

    for (const fillGeometry of fillMeshes) {
      this.areaGroup.add(
        new THREE.Mesh(
          fillGeometry,
          new THREE.MeshBasicMaterial({
            color: AREA_COLOUR,
            transparent: true,
            opacity: 0.25,
            depthTest: false,
            side: THREE.DoubleSide,
          }),
        ),
      );
    }

    // A half-finished area: an open polyline, not yet closed into a polygon —
    // closing it, and filling it, is what `finishAreaMeasurement` means.
    for (let i = 0; i < pending.length; i += 1) {
      points.push(...pending[i]);
      if (i > 0) outline.push(...pending[i - 1], ...pending[i]);
    }

    if (outline.length > 0) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(outline, 3));
      this.areaGroup.add(
        new THREE.LineSegments(
          geometry,
          new THREE.LineBasicMaterial({ color: AREA_COLOUR, depthTest: false, transparent: true }),
        ),
      );
    }

    if (points.length > 0) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(points, 3));
      this.areaGroup.add(
        new THREE.Points(
          geometry,
          new THREE.PointsMaterial({
            color: AREA_COLOUR,
            size: 9,
            sizeAttenuation: false,
            depthTest: false,
            transparent: true,
          }),
        ),
      );
    }

    this.scene.add(this.areaGroup);
  }

  /**
   * Draw volume measurements. Only the `"box"` kind draws anything here — a
   * wireframe of its axis-aligned corners; an `"element"` kind is already
   * visible through the entity's own selection highlight (`setSelection`),
   * set alongside the measurement itself when it is taken.
   */
  setVolumeMeasurements(measurements: VolumeMeasurement[], pendingCorner: Vec3 | null = null) {
    this.scene.remove(this.volumeGroup);
    disposeGroup(this.volumeGroup);
    this.volumeGroup = new THREE.Group();
    this.volumeGroup.renderOrder = 999;

    const edges: number[] = [];
    const points: number[] = [];

    for (const measurement of measurements) {
      if (measurement.kind !== "box") continue;
      edges.push(...boxEdgePositions(measurement.corner1, measurement.corner2));
    }

    if (pendingCorner) points.push(...pendingCorner);

    if (edges.length > 0) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(edges, 3));
      this.volumeGroup.add(
        new THREE.LineSegments(
          geometry,
          new THREE.LineBasicMaterial({
            color: VOLUME_BOX_COLOUR,
            depthTest: false,
            transparent: true,
          }),
        ),
      );
    }

    if (points.length > 0) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(points, 3));
      this.volumeGroup.add(
        new THREE.Points(
          geometry,
          new THREE.PointsMaterial({
            color: VOLUME_BOX_COLOUR,
            size: 9,
            sizeAttenuation: false,
            depthTest: false,
            transparent: true,
          }),
        ),
      );
    }

    this.scene.add(this.volumeGroup);
  }

  /**
   * Show, move or hide the snap preview — where the measurement tool's next
   * click would land, and (via `type`) which shape marks it: a square for a
   * corner, a triangle for an edge midpoint, a pair of chevrons for a point on an edge.
   * A null `type` hides every marker: called on every pointer move, including
   * the common case of hovering a face with nothing within snap distance, or
   * empty space, where there is nothing to show.
   *
   * Whether it is currently showing, and which type, is mirrored onto
   * `data-snap-preview`/`data-snap-preview-type` on the canvas's marker
   * element, the same way `setEntityVisibility` reports through
   * `data-rendered-models` — a per-pointer-move value has no business
   * becoming a React state write, but a test still needs a way to ask "is
   * the marker actually there, and which shape" instead of trusting the code
   * that decided to draw it.
   */
  setSnapPreview(point: Vec3 | null, type: SnapTargetType | null) {
    const marker = document.querySelector<HTMLElement>("[data-rendered-models]");

    if (!point || !type) {
      for (const preview of Object.values(this.snapPreviewMarkers)) preview.visible = false;
      if (marker) {
        marker.dataset.snapPreview = "false";
        delete marker.dataset.snapPreviewType;
      }
      return;
    }

    for (const [previewType, preview] of Object.entries(this.snapPreviewMarkers)) {
      preview.visible = previewType === type;
    }
    const positions = this.snapPreviewMarkers[type].geometry.getAttribute(
      "position",
    ) as THREE.BufferAttribute;
    positions.setXYZ(0, point[0], point[1], point[2]);
    positions.needsUpdate = true;
    if (marker) {
      marker.dataset.snapPreview = "true";
      marker.dataset.snapPreviewType = type;
    }
  }

  /** Screen position for a measurement's label. */
  labelPosition(measurement: Measurement): ScreenPoint {
    return this.projectPoint(midpoint(measurement));
  }

  /** Screen position for the horizontal (plan) leg's label. */
  horizontalLabelPosition(measurement: Measurement): ScreenPoint {
    return this.projectPoint(horizontalMidpoint(measurement));
  }

  /** Screen position for the vertical leg's label. */
  verticalLabelPosition(measurement: Measurement): ScreenPoint {
    return this.projectPoint(verticalMidpoint(measurement));
  }

  /** Screen position for an angle measurement's label, out along the bisector. */
  angleLabelPosition(measurement: AngleMeasurement): ScreenPoint {
    return this.projectPoint(angleLabelPoint(measurement));
  }

  /** Screen position for an area measurement's label, at the polygon's vertex average. */
  areaLabelPosition(measurement: AreaMeasurement): ScreenPoint {
    const point =
      measurement.kind === "face"
        ? facePatchCentroid(measurement.triangles)
        : polygonCentroid(measurement.points);
    return this.projectPoint(point);
  }

  /** Screen position for a volume measurement's label. */
  volumeLabelPosition(measurement: VolumeMeasurement): ScreenPoint {
    const point =
      measurement.kind === "element"
        ? measurement.centroid
        : boxCentre(measurement.corner1, measurement.corner2);
    return this.projectPoint(point);
  }

  /** PNG data URL of the current view, for BCF snapshots. */
  snapshot(): string {
    this.flushSectionCaps(true);
    this.renderFrame();

    /*
      Composite the globe under the model.

      The model's canvas is transparent so the globe can show through it on
      screen (see the `alpha` option above). That makes `toDataURL` on it alone
      a mostly-transparent PNG whenever the world context is on — measured at
      2083 of 2304 sampled pixels — which renders as blank wherever a BCF
      snapshot is shown. The two canvases are separate WebGL contexts and
      cannot share a buffer, so the only way to capture what the author is
      looking at is to draw one over the other.

      With no globe the model canvas is opaque already and this is a copy.
    */
    const model = this.renderer.domElement;
    const globe = getGlobeCanvas()?.querySelector("canvas") ?? null;

    if (!globe) return model.toDataURL("image/png");

    const composite = document.createElement("canvas");
    composite.width = model.width;
    composite.height = model.height;

    const context = composite.getContext("2d");
    if (!context) return model.toDataURL("image/png");

    // The two canvases can differ in backing size — Cesium sizes its own from
    // the container, and the device pixel ratios need not agree — so the globe
    // is scaled to the model's frame rather than blitted one to one.
    context.drawImage(globe, 0, 0, composite.width, composite.height);
    context.drawImage(model, 0, 0, composite.width, composite.height);

    return composite.toDataURL("image/png");
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.frame);
    this.resizeObserver.disconnect();
    this.setGlobe(null, null);
    this.setContextGeometry(null);
    this.controls.removeEventListener("change", this.notifyCameraRotation);
    window.removeEventListener("wheel", this.onWheel, { capture: true });
    window.removeEventListener("keydown", this.onFlyKeyDown);
    window.removeEventListener("keyup", this.onFlyKeyUp);
    window.removeEventListener("blur", this.stopFlying);
    document.removeEventListener("visibilitychange", this.stopFlying);
    this.cameraRotationListeners.clear();
    this.projectionListeners.clear();
    this.orbitPivot.dispose();
    this.controls.dispose();
    for (const modelId of [...this.models.keys()]) this.removeModel(modelId);
    for (const id of [...this.pointClouds.keys()]) this.removePointCloud(id);
    this.exitPanorama();
    this.pointEdl.dispose();
    this.ghostMaterial?.dispose();
    this.surfaceUniforms.uSurfaceMaps.value.dispose();
    this.surfaceUniforms.uSurfaceDetail.value.dispose();
    disposeGroup(this.measurementGroup);
    disposeGroup(this.angleGroup);
    disposeGroup(this.areaGroup);
    disposeGroup(this.volumeGroup);
    disposeObject(this.sectionGizmoGroup);
    this.clearSectionCaps();
    for (const preview of Object.values(this.snapPreviewMarkers)) {
      preview.geometry.dispose();
      const material = preview.material as THREE.PointsMaterial;
      material.map?.dispose();
      material.dispose();
    }
    this.renderer.dispose();
  }
}

function normaliseRadians(value: number): number {
  return Math.atan2(Math.sin(value), Math.cos(value));
}

function normaliseDegrees(value: number): number {
  const normalised = ((value + 180) % 360 + 360) % 360 - 180;
  return normalised === -180 ? 180 : normalised;
}

/** Release the geometries and materials of an overlay group. */
function disposeGroup(group: THREE.Group) {
  for (const child of group.children) {
    const drawable = child as THREE.Mesh | THREE.Line | THREE.Points;
    drawable.geometry?.dispose();
    const material = drawable.material as THREE.Material | THREE.Material[];
    if (Array.isArray(material)) material.forEach((m) => m.dispose());
    else material?.dispose();
  }
  group.clear();
}

/** Dispose a nested helper, including sprite textures. */
function disposeObject(root: THREE.Object3D) {
  root.traverse((child) => {
    const drawable = child as THREE.Mesh | THREE.Line | THREE.Points | THREE.Sprite;
    drawable.geometry?.dispose();
    const material = drawable.material as
      | (THREE.Material & { map?: THREE.Texture | null })
      | Array<THREE.Material & { map?: THREE.Texture | null }>
      | undefined;
    const disposeMaterial = (item: THREE.Material & { map?: THREE.Texture | null }) => {
      item.map?.dispose();
      item.dispose();
    };
    if (Array.isArray(material)) material.forEach(disposeMaterial);
    else if (material) disposeMaterial(material);
  });
  root.clear();
}
