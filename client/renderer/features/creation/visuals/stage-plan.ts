import { atom } from 'nanostores'

import { currentDayPhase, type DayPhase } from '@/shared/lib/day-phase'
import { stageAssetKey } from '@/shared/lib/stage-video-cache'

import type { ApiSchemas } from '../../../../../shared/api.generated'

import { canAutoSelect, type CatalogEntry } from './selection'
import {
  commandTargetsSurface,
  type VisualPlayCommand,
  type VisualsPresentation,
  type VisualTargetSurface
} from './types'

type LayerMedia = ApiSchemas['StageLayerMedia']
type StageLayout = ApiSchemas['StageCompositionLayout']
type SceneReference = ApiSchemas['SceneMediaRef']

interface StageActorPlan {
  visualId: string
  version: number
  url: string
  posterUrl: string | null
  width: number
  height: number
  loop: boolean
  body: ApiSchemas['ActorClipBody'] | null
}

export interface StageScenePlan {
  visualId: string | null
  version: number | null
  url: string
  posterUrl: string | null
  fallbackScene: SceneReference | null
  sceneContentHash: string | null
  isVideo: boolean
  phaseMatched: boolean
}

interface LocalStagePlay {
  id: string
  visualId: string
  version: number
  target: 'actor' | 'background'
  expiresAt: string | null
}

export interface StagePlan {
  actor: StageActorPlan | null
  actorStillUrl: string | null
  scene: StageScenePlan | null
  cinematic: LayerMedia | null
  layout: StageLayout
  dayPhase: DayPhase
  localPlay: LocalStagePlay | null
}

export interface AmbientChoice {
  id: string
  visualId: string
  version: number
}

export interface WakePerformance {
  id: string
  expiresAt: string
  clip: CatalogEntry
  scene: StageScenePlan | null
}

interface StageOptions {
  surface?: VisualTargetSurface
  ambient?: AmbientChoice | null
  wake?: WakePerformance | null
  failedMedia?: ReadonlySet<string>
}

const DEFAULT_LAYOUT: StageLayout = {
  layer_order: ['scene', 'actor', 'effects'],
  fit: 'contain',
  actor_position: [0.5, 1],
  safe_area: [0, 0, 1, 1]
}

export const $stagePlan = atom<StagePlan>(deriveStagePlan(null, null))

export function mediaKey(entry: Pick<CatalogEntry, 'visual_id' | 'version'>): string {
  return `${entry.visual_id}:${entry.version}`
}

export function pendingStaticPresentation(presentation: VisualsPresentation | null) {
  const target = presentation?.static_presentation

  return target &&
    !presentation?.pending_play &&
    target.receipt_kind === null &&
    (!target.retry_at || Date.parse(target.retry_at) <= Date.now())
    ? target
    : null
}

export function ambientCandidates(
  presentation: VisualsPresentation,
  failed?: ReadonlySet<string>,
  surface: VisualTargetSurface = 'sprite'
): CatalogEntry[] {
  const plan = presentation.stage_plan

  if (!plan) {
    return []
  }

  const usable = (entry: CatalogEntry): boolean => !failed?.has(stageAssetKey(entry.media_url)) && canAutoSelect(entry)

  if (surface !== 'sprite') {
    const wallpaper = surface === 'desktop' ? desktopStandbyWallpaper(presentation, failed) : null

    return cinematicVariants(plan, Boolean(wallpaper)).filter(
      entry =>
        entry.asset_kind === 'cinematic' && entry.media_kind === 'video' && entry.clip_kind === 'loop' && usable(entry)
    )
  }

  const actors = plan.actor_variants.filter(usable)

  return actors.length > 0 ? actors : plan.fallback_actor_variants.filter(usable)
}

function phaseAllowed(media: LayerMedia, phase: DayPhase): boolean {
  return media.day_phase === null || media.day_phase === phase
}

function displayableLayer(media: LayerMedia | null | undefined, failed?: ReadonlySet<string>): LayerMedia | null {
  if (!media || !failed?.has(stageAssetKey(media.media_url))) {
    return media ?? null
  }

  if (media.media_kind !== 'video' || !media.poster_url || failed.has(stageAssetKey(media.poster_url))) {
    return null
  }

  return {
    ...media,
    media_url: media.poster_url,
    media_kind: 'image',
    clip_kind: null,
    duration_ms: null,
    poster_url: null
  }
}

export function desktopStandbyWallpaper(presentation: VisualsPresentation | null, failed?: ReadonlySet<string>) {
  const composition = presentation?.default_wallpaper?.composition
  const media = displayableLayer(composition?.media?.cinematic ?? composition?.media?.scene, failed)

  return composition && media ? { composition, media } : null
}

function cinematicVariants(plan: VisualsPresentation['stage_plan'] | undefined, hasWallpaper: boolean): CatalogEntry[] {
  return plan && (!hasWallpaper || plan.desktop_activity) ? plan.cinematic_variants : []
}

export function sceneForStage(
  media: LayerMedia | null | undefined,
  material: SceneReference | null | undefined,
  phase: DayPhase,
  matchPhase = true
): StageScenePlan | null {
  if (media?.asset_kind === 'scene' && (!matchPhase || phaseAllowed(media, phase))) {
    return {
      visualId: media.visual_id,
      version: media.version,
      url: media.media_url,
      posterUrl: media.poster_url ?? material?.path ?? null,
      fallbackScene: media.media_kind === 'video' && !media.poster_url ? (material ?? null) : null,
      sceneContentHash: media.scene_content_hash,
      isVideo: media.media_kind === 'video',
      phaseMatched: !matchPhase || media.day_phase === phase
    }
  }

  return material
    ? {
        visualId: null,
        version: null,
        url: material.path,
        posterUrl: null,
        fallbackScene: material,
        sceneContentHash: material.content_hash,
        isVideo: false,
        phaseMatched: false
      }
    : null
}

function actorFromEntry(entry: LayerMedia | null | undefined): StageActorPlan | null {
  if (!entry || entry.asset_kind !== 'actor' || entry.media_kind !== 'video') {
    return null
  }

  return {
    visualId: entry.visual_id,
    version: entry.version,
    url: entry.media_url,
    posterUrl: entry.body?.first_frame_path ?? entry.poster_url ?? null,
    width: entry.width,
    height: entry.height,
    loop: entry.clip_kind !== 'once',
    body: entry.body ?? null
  }
}

/** 以服务端候选为基准，正在播放的点播和新鲜起身事件才临时覆盖。 */
export function deriveStagePlan(
  presentation: VisualsPresentation | null,
  command: VisualPlayCommand | null,
  { surface = 'sprite', ambient = null, wake = null, failedMedia }: StageOptions = {}
): StagePlan {
  const target = presentation?.stage_plan
  const dayPhase = target?.day_phase ?? currentDayPhase()
  const composition = presentation?.composition
  const staticTarget = presentation?.static_presentation
  const fallbackMaterial = staticTarget?.scene ?? composition?.scene_material
  const full = surface !== 'sprite'
  const wallpaper = surface === 'desktop' ? desktopStandbyWallpaper(presentation, failedMedia) : null
  const candidates = presentation ? ambientCandidates(presentation, failedMedia, surface) : []
  const selected = candidates.find(entry => ambient && mediaKey(entry) === `${ambient.visualId}:${ambient.version}`)
  const choice = selected ?? candidates[0]

  const regularActor = full ? null : actorFromEntry(choice)

  const scene = sceneForStage(
    displayableLayer(target?.scene_media, failedMedia),
    target?.scene ?? fallbackMaterial,
    dayPhase
  )

  const still =
    full && !choice
      ? cinematicVariants(target, Boolean(wallpaper))
          .map(entry => displayableLayer(entry, failedMedia))
          .find(entry => entry?.media_kind === 'image')
      : null

  const showWallpaper = wallpaper !== null && !choice && !still

  const regularScene =
    showWallpaper && wallpaper.media.asset_kind === 'scene'
      ? sceneForStage(wallpaper.media, wallpaper.composition.scene_material, dayPhase, false)
      : scene

  const cinematic = full
    ? (choice ?? still ?? (showWallpaper && wallpaper.media.asset_kind === 'cinematic' ? wallpaper.media : null))
    : null

  const layout =
    (showWallpaper
      ? wallpaper.composition.layout
      : composition?.mode === (cinematic ? 'cinematic' : 'layered')
        ? composition.layout
        : null) ?? DEFAULT_LAYOUT

  const actorStillUrl = full ? null : (regularActor?.posterUrl ?? target?.actor_still_url ?? null)

  const base: StagePlan = {
    actor: regularActor,
    actorStillUrl,
    scene: regularScene,
    cinematic,
    layout,
    dayPhase,
    localPlay: null
  }

  if (command && !commandTargetsSurface(command, surface)) {
    command = null
  }

  if (command?.asset_kind === 'actor' && command.media_kind === 'video') {
    const committedScene = composition?.media?.scene

    return {
      ...base,
      actor: {
        visualId: command.visual_id,
        version: command.visual_version,
        url: command.media_path,
        posterUrl: command.body?.first_frame_path ?? command.poster_path ?? null,
        width: 0,
        height: 0,
        loop: command.loop,
        body: command.body ?? null
      },
      cinematic: null,
      scene: regularScene ?? sceneForStage(displayableLayer(committedScene, failedMedia), fallbackMaterial, dayPhase)
    }
  }

  if (command?.asset_kind === 'scene') {
    return {
      ...base,
      cinematic: null,
      layout: composition?.mode === 'layered' ? composition.layout : DEFAULT_LAYOUT,
      scene: {
        visualId: command.visual_id,
        version: command.visual_version,
        url: command.media_path,
        posterUrl: command.poster_path ?? null,
        fallbackScene: null,
        sceneContentHash: command.scene?.content_hash ?? null,
        isVideo: command.media_kind === 'video',
        phaseMatched: command.day_phase === dayPhase
      }
    }
  }

  if (command?.asset_kind === 'cinematic') {
    return { ...base, actor: null, layout: composition?.mode === 'cinematic' ? composition.layout : DEFAULT_LAYOUT }
  }

  if (wake && wake.clip.asset_kind === (full ? 'cinematic' : 'actor')) {
    if (full) {
      return {
        ...base,
        cinematic: wake.clip,
        localPlay: {
          id: wake.id,
          visualId: wake.clip.visual_id,
          version: wake.clip.version,
          target: 'background',
          expiresAt: wake.expiresAt
        }
      }
    }

    return {
      ...base,
      actor: actorFromEntry(wake.clip),
      actorStillUrl: actorStillUrl ?? wake.clip.body?.last_frame_path ?? wake.clip.body?.first_frame_path ?? null,
      scene: wake.scene ?? scene,
      cinematic: null,
      localPlay: {
        id: wake.id,
        visualId: wake.clip.visual_id,
        version: wake.clip.version,
        target: 'actor',
        expiresAt: wake.expiresAt
      }
    }
  }

  if (selected && choice && ambient && regularActor) {
    base.localPlay = {
      id: ambient.id,
      visualId: choice.visual_id,
      version: choice.version,
      target: 'actor',
      expiresAt: null
    }
  }

  return base
}
