import { useStore } from '@nanostores/react'
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { $companionVoiceId } from '@/features/character'
import {
  $voiceCatalogRevision,
  fetchVoiceCatalog,
  matchVoicePreference,
  type VoiceCatalog,
  type VoiceDesignPreview,
  voiceSelectionId
} from '@/features/speech'
import { usePanelActivity } from '@/shared/context/panel-activity'
import { useAsyncGuard } from '@/shared/hooks/use-async-guard'
import { useReconnectReload } from '@/shared/hooks/use-reconnect-reload'
import { $locale } from '@/shared/store/locale'
import { $surfaceRole, $surfaceScreenLocked, $surfaceSpriteVisible } from '@/shared/store/surfaces'
import { useStrings } from '@/shared/strings'
import { type CreationFeedbackState } from '@/ui'

import { useVoiceSample } from '../use-voice-sample'
import { $voiceCreation, createDesignedVoice, updateVoiceCreation, type VoiceTab } from '../voice-creation-store'

import { useVoiceOperations, type VoiceSelectionHandler } from './use-voice-operations'
import { useVoicePreview } from './use-voice-preview'

export interface VoiceManagerProps {
  intro?: ReactNode
  compact?: boolean
  preference?: string
  disabled?: boolean
  onVoiceSelected?: VoiceSelectionHandler
}

export function useVoiceManager({ compact = false, disabled = false, onVoiceSelected, preference }: VoiceManagerProps) {
  const dict = useStrings()
  const t = dict.voice
  const locale = useStore($locale)
  const catalogRevision = useStore($voiceCatalogRevision)
  const currentVoice = useStore($companionVoiceId)
  const panelActive = usePanelActivity()
  const screenLocked = useStore($surfaceScreenLocked)
  const surfaceRole = useStore($surfaceRole)
  const spriteVisible = useStore($surfaceSpriteVisible)
  const [documentVisible, setDocumentVisible] = useState(document.visibilityState === 'visible')
  const active = panelActive && documentVisible && !screenLocked && (surfaceRole !== 'sprite' || spriteVisible)
  const activeRef = useRef(active)

  const viewEligible = (): boolean =>
    activeRef.current &&
    document.visibilityState === 'visible' &&
    !$surfaceScreenLocked.get() &&
    ($surfaceRole.get() !== 'sprite' || $surfaceSpriteVisible.get())

  useLayoutEffect(() => {
    activeRef.current = active

    return () => {
      activeRef.current = false
    }
  }, [active])

  const begin = useAsyncGuard()
  const [catalog, setCatalog] = useState<VoiceCatalog | null>()
  const [recommendations, setRecommendations] = useState<string[] | null>([])
  const { reloadKey, reload } = useReconnectReload()
  const creation = useStore($voiceCreation)

  const { tab: storedTab, prompt, designPreview, clonePreview, phase: operationState, error, outcome } = creation

  const pendingCustom =
    creation.confirmation !== null ||
    designPreview !== null ||
    clonePreview !== null ||
    (storedTab !== 'fixed' &&
      (operationState !== 'idle' ||
        outcome === 'unknown' ||
        (Boolean(error) && creation.errorCode !== null) ||
        (storedTab === 'clone' && creation.sample !== null && outcome !== 'saved')))

  const [customOpen, setCustomOpen] = useState(pendingCustom)

  const customTab =
    creation.confirmation?.preview.kind ??
    (storedTab === 'fixed' ? (clonePreview && !designPreview ? 'clone' : 'design') : storedTab)

  const tab = compact ? storedTab : customOpen ? customTab : 'fixed'

  const [genderFilter, setGenderFilter] = useState('')
  const [voiceQuery, setVoiceQuery] = useState('')
  const [showAll, setShowAll] = useState(false)
  const sample = useVoiceSample(active && tab === 'clone')
  const selectedSample = sample.sample
  const busy = operationState !== 'idle'
  const confirming = operationState === 'confirming'
  const blocked = disabled || busy || outcome === 'unknown' || sample.busy || !active
  const playbackBlocked = disabled || sample.recording || !active || operationState === 'cancelling'

  const preview = useVoicePreview({
    active,
    onBeforePlay: sample.clearError,
    viewEligible
  })

  const operations = useVoiceOperations({
    active,
    begin,
    clearPlaybackError: () => preview.setPlaybackError(null),
    clearSampleError: sample.clearError,
    disabled,
    onVoiceSelected,
    sampleBusy: sample.busy,
    stopPreview: preview.stop,
    t,
    viewEligible
  })

  useEffect(() => {
    const onVisibility = (): void => setDocumentVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', onVisibility)

    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])

  useEffect(() => {
    if (!active) {
      return
    }

    let cancelled = false
    const mounted = begin()
    setCatalog(value => value ?? undefined)

    void fetchVoiceCatalog().then(next => {
      if (cancelled || !mounted()) {
        return
      }

      setCatalog(next)

      if (!next) {
        return
      }

      const { initializedTab, initializedPrompt } = $voiceCreation.get()
      const selected = next.custom_voices.find(voice => voice.voice_id === $companionVoiceId.get())
      const saved = next.custom_voices.find(voice => voice.kind === 'design')

      if ((compact && !initializedTab) || !initializedPrompt) {
        updateVoiceCreation({
          ...(compact && !initializedTab && { initializedTab: true, ...(selected && { tab: selected.kind }) }),
          initializedPrompt: true,
          ...(!initializedPrompt && saved && { prompt: saved.prompt, provider: saved.provider })
        })
      }
    })

    return () => {
      cancelled = true
    }
  }, [active, reloadKey, catalogRevision, begin, compact])

  useEffect(() => {
    if (!active || !preference?.trim()) {
      return
    }

    let cancelled = false
    void matchVoicePreference(preference, locale).then(matches => {
      if (!cancelled) {
        setRecommendations(matches)
      }
    })

    return () => {
      cancelled = true
    }
  }, [active, preference, locale])

  const runDesign = (mode: 'auto' | 'feedback' | 'preview'): void => {
    if (!compact && !blocked && storedTab !== 'design') {
      updateVoiceCreation({ tab: 'design', initializedTab: true })
    }

    preview.previewCreation(blocked, () => createDesignedVoice(mode, preference))
  }

  const toggleCustom = (): void => {
    preview.stop()
    preview.setPlaybackError(null)

    if (!customOpen && !pendingCustom) {
      updateVoiceCreation({ outcome: null, error: null, errorCode: null })
    }

    setCustomOpen(value => !value)
  }

  const chooseTab = (value: VoiceTab): void => {
    if (value === tab || confirming || operationState === 'cancelling') {
      return
    }

    preview.stop()
    preview.setPlaybackError(null)

    const latest = $voiceCreation.get()
    updateVoiceCreation({
      tab: value,
      initializedTab: true,
      ...(latest.phase === 'idle' && latest.outcome !== 'unknown' ? { outcome: null, error: null } : {})
    })
  }

  const query = voiceQuery.trim().toLowerCase()

  const available = useMemo(() => {
    const list = catalog?.voices.filter(voice => voice.language === locale || voice.language === 'multi') ?? []

    if (!preference?.trim() || !recommendations?.length) {
      return list
    }

    const remaining = new Map(list.map(voice => [voiceSelectionId(voice), voice]))
    const priority = []

    for (const id of recommendations) {
      const match = remaining.get(id)

      if (match) {
        priority.push(match)
        remaining.delete(id)
      }
    }

    return [...priority, ...remaining.values()]
  }, [catalog, locale, preference, recommendations])

  const voices = available.filter(
    voice =>
      (!genderFilter || voice.gender === genderFilter) &&
      (!query || voice.label.toLowerCase().includes(query) || voice.tags.some(tag => tag.toLowerCase().includes(query)))
  )

  const canExpand = compact && !genderFilter && !query && voices.length > 3

  const displayedVoices =
    canExpand && !showAll
      ? voices.filter((voice, index) => index < 3 || voiceSelectionId(voice) === currentVoice)
      : voices

  const currentFixed = catalog?.voices.find(voice => voiceSelectionId(voice) === currentVoice)
  const currentCustom = catalog?.custom_voices.find(voice => voice.voice_id === currentVoice)
  const customLabels = { design: t.designHeading, clone: t.cloneHeading }

  const currentVoiceLabel =
    currentFixed?.label || (currentCustom ? customLabels[currentCustom.kind] : t.savedUnavailable)

  const candidate =
    tab === 'design'
      ? designPreview?.prompt === prompt.trim()
        ? designPreview
        : null
      : tab === 'clone' && creation.cloneSampleId === selectedSample?.sample_id
        ? clonePreview
        : null

  const designStep = operationState === 'describing' || !prompt.trim() ? 0 : candidate ? 2 : 1

  const operationTitle =
    operationState === 'confirming'
      ? t.saving
      : operationState === 'cancelling'
        ? t.cancelling
        : operationState === 'describing'
          ? t.designingDescription
          : t.generatingTrial

  const status: { state: CreationFeedbackState; title?: string; description?: string } | null = busy
    ? { state: 'working', description: confirming ? undefined : dict.creation.canLeave }
    : outcome === 'unknown'
      ? {
          state: 'unknown',
          title: dict.creation.unknown,
          description: creation.confirmation
            ? t.confirmUnknown
            : creation.errorCode === 'cancel'
              ? t.cancelFailed
              : t.generationUnknown
        }
      : error || (tab === 'clone' && sample.error)
        ? { state: 'error', title: error || sample.error || t.designFailed }
        : sample.busy
          ? {
              state: sample.recording ? 'waiting' : 'working',
              title: sample.recording ? t.recordingHint : t.uploadingAudio
            }
          : outcome === 'saved'
            ? null
            : candidate
              ? { state: 'review', title: t.trialReady, description: t.trialReadyHint }
              : outcome === 'cancelled'
                ? { state: 'cancelled', title: dict.creation.cancelled }
                : tab === 'clone' && selectedSample
                  ? { state: 'waiting', title: t.sampleReady, description: t.sampleReadyHint }
                  : null

  const customAvailable =
    (tab === 'design' && catalog?.supports_voice_design) || (tab === 'clone' && catalog?.supports_voice_clone)

  return {
    dict,
    currentVoice,
    active,
    catalog,
    retryCatalog: reload,
    matchFailed: Boolean(preference?.trim() && recommendations === null),
    creation,
    tab,
    pendingCustom,
    customOpen,
    toggleCustom,
    genderFilter,
    setGenderFilter,
    voiceQuery,
    setVoiceQuery,
    showAll,
    setShowAll,
    canExpand,
    hasVoices: available.length > 0,
    preview,
    sample,
    busy,
    confirming,
    blocked,
    playbackBlocked,
    previewCreation: (create: () => Promise<VoiceDesignPreview | null>) => preview.previewCreation(blocked, create),
    operations,
    runDesign,
    chooseTab,
    displayedVoices,
    currentFixed,
    currentCustom,
    customLabels,
    currentVoiceLabel,
    candidate,
    designStep,
    operationTitle,
    status,
    customAvailable
  }
}
