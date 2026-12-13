import { useStore } from '@nanostores/react'

import { MediaPreview } from '@/features/media'
import { MediaReviewButton } from '@/features/media-review'
import { usePanelAction } from '@/shared/hooks/use-panel-action'
import { captureAuthScope } from '@/shared/lib/authed-api'
import { failureText } from '@/shared/lib/ipc-error'
import { requestResource } from '@/shared/lib/resource-request'
import { useStrings } from '@/shared/strings'
import { BTN_GHOST, BTN_PRIMARY, BTN_SUBTLE, INPUT_CLASS, PanelSelect, Pill } from '@/ui'

import type { ApiSchemas } from '../../../../../shared/api.generated'
import { useVisualMaterialGroups } from '../../../../../shared/use-visual-material-groups'
import {
  type MaterialOption,
  materialSelection,
  visualAnalysisControls,
  visualMaterialControls
} from '../../../../../shared/visual-materials'

import { visualsApi } from './api'
import { loadVisualDetail, refreshVisuals } from './library'
import { VISUAL_BODY, VISUAL_FIELD, VISUAL_META } from './visual-text'
import { $visualsUi, updateVisualsUi } from './visuals-state'

async function refreshAnalysis(visualId: string) {
  await Promise.all([loadVisualDetail(visualId, { fresh: true }), refreshVisuals()])
}

export function VisualImportAnalysis({
  job,
  visualId
}: {
  job: ApiSchemas['ImportAnalysisView']
  visualId: string
}): React.JSX.Element {
  const a = useStrings().visuals.analysis
  const { active, review, applyResult, retry, error: jobError } = visualAnalysisControls(job)
  const { run, busy } = usePanelAction()
  const groups = useVisualMaterialGroups(requestResource, job, captureAuthScope)
  const error = groups.find(group => group.error)?.error
  const ui = useStore($visualsUi)
  const notesKey = `${visualId}:analysis`
  const notes = ui.analysisNotes?.[notesKey] ?? ''
  const blockers = job.result?.blocking_reasons ?? []

  const flowHint =
    job.state === 'awaiting_input'
      ? a.awaitingHint
      : review
        ? a.reviewHint
        : applyResult
          ? a.confirmationHint
          : active
            ? a.processingHint
            : null

  const command = (body: ApiSchemas['ImportAnalysisRequest']): void => {
    void run(
      async () => {
        await visualsApi.analyze(visualId, { ...body, expected_revision: job.revision })
        await refreshAnalysis(visualId)
      },
      { failure: a.failed }
    )
  }

  return (
    <div className="space-y-4">
      {job.user_notes ? (
        <div className="space-y-1">
          <h3 className={VISUAL_FIELD}>{a.uploadNotes}</h3>
          <p className={`whitespace-pre-wrap break-words ${VISUAL_BODY}`}>{job.user_notes}</p>
        </div>
      ) : null}
      {review ? <MediaReviewButton jobId={job.id} onChanged={() => refreshAnalysis(visualId)} /> : null}
      {applyResult ? (
        <button disabled={busy} onClick={() => command({ command: 'apply_result' })} type="button">
          {a.applyResult}
        </button>
      ) : null}

      {active ? (
        <p className={VISUAL_BODY} role="status">
          {a.stages[job.stage] ?? a.working}
        </p>
      ) : null}
      {flowHint ? <p className={VISUAL_BODY}>{flowHint}</p> : null}
      {blockers.length > 0 ? (
        <ul className={`list-inside list-disc space-y-1 ${VISUAL_BODY}`} role="status">
          {blockers.map(block => (
            <li key={block.code}>{block.reason}</li>
          ))}
        </ul>
      ) : null}
      {groups.map(group => (
        <section
          aria-label={a.groups[group.kind]}
          className="space-y-3 rounded-xl border border-line-hairline bg-fill-faint/40 p-4"
          key={group.kind}
        >
          <h3 className={VISUAL_FIELD}>{a.groups[group.kind]}</h3>
          {group.components.length === 0 ? (
            <p className={VISUAL_META}>{!job.result ? (active ? a.working : a.pending) : a.empty}</p>
          ) : (
            group.components.map(component => (
              <MaterialRow
                component={component}
                key={`${visualId}:${component.observation.key}`}
                options={group.options}
                visualId={visualId}
              />
            ))
          )}
        </section>
      ))}
      {error ? (
        <p className="text-sm text-danger-fg" role="alert">
          {failureText(error, a.failed)}
        </p>
      ) : null}
      {jobError ? (
        <p className={VISUAL_BODY} role="status">
          {jobError}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {active ? (
          <button className={BTN_SUBTLE} disabled={busy} onClick={() => command({ command: 'cancel' })} type="button">
            {a.cancel}
          </button>
        ) : retry ? (
          <button className={BTN_SUBTLE} disabled={busy} onClick={() => command({ command: 'retry' })} type="button">
            {a.retry}
          </button>
        ) : null}
      </div>
      {job.result ? (
        <details className="space-y-3">
          <summary className={`cursor-pointer ${VISUAL_META}`}>{a.manage}</summary>
          <label className={`block space-y-2 ${VISUAL_BODY}`}>
            <span>{a.notes}</span>
            <input
              className={INPUT_CLASS}
              maxLength={2000}
              onChange={event =>
                updateVisualsUi({
                  analysisNotes: { ...$visualsUi.get().analysisNotes, [notesKey]: event.currentTarget.value }
                })
              }
              value={notes}
            />
          </label>
          <button
            className={BTN_GHOST}
            disabled={busy || active}
            onClick={() => command({ command: 'reanalyze', notes })}
            type="button"
          >
            {a.reanalyze}
          </button>
        </details>
      ) : null}
    </div>
  )
}

function MaterialRow({
  component,
  options,
  visualId
}: {
  component: ApiSchemas['ImportComponentView']
  options: MaterialOption[]
  visualId: string
}): React.JSX.Element {
  const a = useStrings().visuals.analysis
  const ui = useStore($visualsUi)
  const key = `${visualId}:${component.observation.key}`
  const chosen = ui.analysisSelections?.[key] ?? ''
  const notes = ui.analysisNotes?.[key] ?? component.notes
  const { run, busy } = usePanelAction()
  const controls = visualMaterialControls(component, options)
  const disabled = busy || controls.busy

  const choose = (command: ApiSchemas['ImportSelection']['command'], materialId?: string): void => {
    void run(
      async () => {
        try {
          await visualsApi.analyze(visualId, materialSelection(component, command, notes, materialId))
        } finally {
          await refreshAnalysis(visualId)
        }
      },
      { failure: a.failed }
    )
  }

  return (
    <article aria-busy={disabled} className="space-y-3 border-t border-line-hairline pt-3">
      <div className="flex items-center gap-2">
        <h4 className={`min-w-0 flex-1 ${VISUAL_FIELD}`}>{controls.name}</h4>
        <Pill tone={component.operation_state === 'failed' ? 'warning' : controls.linked ? 'accent' : 'muted'}>
          {component.operation_state === 'running'
            ? (a.stages[component.operation_stage] ?? a.states.running)
            : a.components[controls.status]}
        </Pill>
      </div>
      {controls.pose ? (
        <p className={VISUAL_META}>{a.pose}</p>
      ) : component.creation_method === 'generated' ? (
        <p className={VISUAL_META}>{a.generated}</p>
      ) : null}
      {controls.previewPath ? (
        <MediaPreview type="image" url={controls.previewPath}>
          {({ src, status, onError }) =>
            status === 'ready' ? (
              <img
                alt={component.observation.name}
                className="max-h-40 rounded-lg object-contain"
                onError={onError}
                src={src}
              />
            ) : null
          }
        </MediaPreview>
      ) : null}
      {controls.notice ? (
        <p className={VISUAL_BODY} role="status">
          {component.failure_summary || (controls.confirmation ? component.reason : a.notices[controls.notice])}
        </p>
      ) : null}
      {controls.needsAction && component.can_extract ? (
        <button
          className={BTN_PRIMARY}
          disabled={disabled}
          onClick={() => choose(controls.extractCommand)}
          type="button"
        >
          {a[controls.extractLabel]}
        </button>
      ) : null}
      <details className="space-y-3" open={controls.confirmation || undefined}>
        <summary className={`cursor-pointer ${VISUAL_META}`}>{controls.confirmation ? a.confirm : a.manage}</summary>
        <PanelSelect
          ariaLabel={a.existing}
          disabled={disabled}
          onChange={value =>
            updateVisualsUi({ analysisSelections: { ...$visualsUi.get().analysisSelections, [key]: value } })
          }
          options={[
            { value: '', label: a.select },
            ...options.map(option => ({ value: option.id, label: option.name }))
          ]}
          value={chosen}
          widthClass="w-full"
        />
        <input
          aria-label={a.notes}
          className={INPUT_CLASS}
          disabled={disabled}
          maxLength={2000}
          onChange={event =>
            updateVisualsUi({ analysisNotes: { ...$visualsUi.get().analysisNotes, [key]: event.currentTarget.value } })
          }
          placeholder={a.notes}
          value={notes}
        />
        <div className="flex flex-wrap gap-2">
          <button
            className={chosen ? BTN_PRIMARY : BTN_SUBTLE}
            disabled={disabled || !chosen}
            onClick={() => choose('existing', chosen)}
            type="button"
          >
            {controls.linked ? a.change : a.apply}
          </button>
          {component.created && component.material_id !== null ? (
            <button className={BTN_GHOST} disabled={disabled} onClick={() => choose('undo')} type="button">
              {a.undo}
            </button>
          ) : null}
          {!controls.linked ? (
            <button className={BTN_GHOST} disabled={disabled} onClick={() => choose('skip')} type="button">
              {a.skip}
            </button>
          ) : null}
        </div>
      </details>
    </article>
  )
}
