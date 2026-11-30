/**
 * Entity models for the 3D viewer (P4, see docs/viewer-entities.md): Bedrock geometry from prismarine-viewer's
 * `entities.json` (cut down to these types by scripts/build-viewer.cjs) drawn with textures from the Java client jar.
 * Types without an entry, or whose textures are missing from the jar cache, stay hitbox boxes.
 */

/**
 * Java texture paths in the 1.21.11 jar (below assets/minecraft/textures/), first existing candidate wins. The asset
 * generator copies them to `entity/<key>.png` in the cache; the keys are the only names the viewer routes accept.
 */
export const ENTITY_TEXTURES: Record<string, string[]> = {
  player: ['entity/player/wide/steve', 'entity/steve'],
  chicken: ['entity/chicken/temperate_chicken', 'entity/chicken'],
  cow: ['entity/cow/temperate_cow', 'entity/cow/cow'],
  pig: ['entity/pig/temperate_pig', 'entity/pig/pig'],
  sheep: ['entity/sheep/sheep'],
  sheep_wool: ['entity/sheep/sheep_wool', 'entity/sheep/sheep_fur'],
  llama: ['entity/llama/creamy'],
  cat: ['entity/cat/tabby'],
  zombie: ['entity/zombie/zombie'],
  skeleton: ['entity/skeleton/skeleton'],
  creeper: ['entity/creeper/creeper'],
  spider: ['entity/spider/spider']
}

/**
 * One drawn layer: a geometry of the source entity with one texture. `tint: 'wool'` colours the layer by the sheep's
 * `color` metadata and hides it when the sheep is sheared; `uvOffset` moves Bedrock UVs onto the Java texture layout.
 */
export type EntityLayer = { geometry: string; texture: string; tint?: 'wool'; uvOffset?: [number, number] }
export type EntityModel = {
  source: string; layers: EntityLayer[]; scale?: number
  /** Bones whose cubes are not drawn (capes, item anchors); neverRender bones are always skipped. */
  hide?: string[]
  /** Static bone rotations in Bedrock degrees that the Bedrock geometry only gets from its setup animation. */
  rest?: Record<string, [number, number, number]>
  /** Alex arms: 3 px wide, half a pixel lower (geometry.humanoid.customSlim). */
  slim?: boolean
  pose?: 'armsForward'
}

const PLAYER: EntityModel = { source: 'player', scale: 0.9375, hide: ['cape', 'leftItem', 'rightItem'], layers: [{ geometry: 'default', texture: 'player' }] }

/**
 * Viewer entity type → model. Horse (Java remodelled it in 1.14), bat (1.20.3) and wolf (its Bedrock geometry needs
 * the Molang setup animation) are left out on purpose; villagers stay boxes (Java textures are layered by biome and job).
 */
export const ENTITY_MODELS: Record<string, EntityModel> = {
  player: PLAYER,
  player_slim: { ...PLAYER, slim: true },
  chicken: { source: 'chicken', layers: [{ geometry: 'default', texture: 'chicken' }] },
  cow: { source: 'cow', layers: [{ geometry: 'default', texture: 'cow' }] },
  pig: { source: 'pig', layers: [{ geometry: 'default', texture: 'pig' }] },
  // Java keeps the wool in its own 64x32 texture; Bedrock's wool UVs sit 32 px lower.
  sheep: { source: 'sheep', layers: [{ geometry: 'sheared', texture: 'sheep' }, { geometry: 'default', texture: 'sheep_wool', tint: 'wool', uvOffset: [0, -32] }] },
  llama: { source: 'llama', hide: ['chest1', 'chest2'], layers: [{ geometry: 'default', texture: 'llama' }] },
  trader_llama: { source: 'llama', hide: ['chest1', 'chest2'], layers: [{ geometry: 'default', texture: 'llama' }] },
  cat: { source: 'cat', layers: [{ geometry: 'default', texture: 'cat' }] },
  zombie: { source: 'zombie', pose: 'armsForward', layers: [{ geometry: 'default', texture: 'zombie' }] },
  skeleton: { source: 'skeleton', layers: [{ geometry: 'default', texture: 'skeleton' }] },
  creeper: { source: 'creeper', layers: [{ geometry: 'default', texture: 'creeper' }] },
  spider: {
    source: 'spider', layers: [{ geometry: 'default', texture: 'spider' }],
    rest: {
      leg0: [0, 45, -45], leg1: [0, -45, 45], leg2: [0, 22.5, -33.3], leg3: [0, -22.5, 33.3],
      leg4: [0, -22.5, -33.3], leg5: [0, 22.5, 33.3], leg6: [0, -45, -45], leg7: [0, 45, 45]
    }
  }
}

type Cube = { origin: number[]; size: number[]; uv: number[]; inflate?: number; rotation?: number[]; pivot?: number[]; mirror?: boolean }
type Bone = { name: string; parent?: string; pivot?: number[]; rotation?: number[]; bind_pose_rotation?: number[]; mirror?: boolean; neverRender?: boolean; cubes?: Cube[] }
export type ViewerBone = { name: string; parent?: string; pivot: number[]; rotation?: number[]; bind?: number[]; rest?: number[]; mirror?: boolean; cubes: Cube[] }

const SLIM_ARMS = new Set(['leftArm', 'leftSleeve', 'rightArm', 'rightSleeve'])

/**
 * Cuts prismarine-viewer's `entities.json` down to `ENTITY_MODELS` for the browser (scripts/build-viewer.cjs).
 * Bones keep their place in the hierarchy; hidden and neverRender bones lose their cubes. Throws when a source
 * entity or geometry is missing, so a dependency update cannot silently drop models.
 */
export function viewerEntityModelData (entities: Record<string, { geometry?: Record<string, { bones?: Bone[] }> }>) {
  const models: Record<string, { scale: number; pose?: string; layers: Array<Omit<EntityLayer, 'geometry'> & { bones: ViewerBone[] }> }> = {}
  for (const [type, model] of Object.entries(ENTITY_MODELS)) {
    const hidden = new Set(model.hide ?? [])
    models[type] = {
      scale: model.scale ?? 1, ...(model.pose ? { pose: model.pose } : {}),
      layers: model.layers.map(({ geometry, ...layer }) => {
        const bones = entities[model.source]?.geometry?.[geometry]?.bones
        if (!Array.isArray(bones)) throw new Error(`entities.json has no geometry ${model.source}.${geometry}`)
        return {
          ...layer,
          bones: bones.map(bone => {
            const slim = model.slim && SLIM_ARMS.has(bone.name)
            const drawn = !bone.neverRender && !hidden.has(bone.name)
            const cubes = drawn ? (bone.cubes ?? []).map(cube => slim
              // geometry.humanoid.customSlim: 3-px arms half a pixel lower, the right arm keeps its outer side.
              ? { ...cube, origin: [cube.origin[0] < 0 ? cube.origin[0] + 1 : cube.origin[0], cube.origin[1] - .5, cube.origin[2]], size: [3, cube.size[1], cube.size[2]] }
              : cube) : []
            const pivot = bone.pivot ?? [0, 0, 0]
            return {
              name: bone.name, ...(bone.parent ? { parent: bone.parent } : {}),
              pivot: slim ? [pivot[0], pivot[1] - .5, pivot[2]] : pivot,
              ...(bone.rotation ? { rotation: bone.rotation } : {}), ...(bone.bind_pose_rotation ? { bind: bone.bind_pose_rotation } : {}),
              ...(model.rest?.[bone.name] ? { rest: model.rest[bone.name] } : {}), ...(bone.mirror ? { mirror: true } : {}),
              cubes
            }
          })
        }
      })
    }
  }
  return { models, woolColors: WOOL_COLORS }
}

/** Java dye colours (DyeColor texture diffuse) by Bedrock `color` metadata index, white = 0. */
export const WOOL_COLORS = [0xf9fffe, 0xf9801d, 0xc74ebd, 0x3ab3da, 0xfed83d, 0x80c71f, 0xf38baa, 0x474f52,
  0x9d9d97, 0x169c9c, 0x8932b8, 0x3c44aa, 0x835432, 0x5e7c16, 0xb02e26, 0x1d1d21]
