import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'

import { isRecord } from '../../../../shared/is-record'

import { MAX_HOST_CONTROL_BYTES, MAX_HOST_SNAPSHOT_BYTES, parseMessage } from './protocol'

interface HelperProcessOptions {
  helperPath: string
  journalPath: string
}

interface HelperHandlers {
  message: (message: Record<string, unknown>) => void
  failure: (reason: string) => void
  close: (code: number | null, signal: NodeJS.Signals | null, stderr: string) => void
}

export function createHelperProcesses({ helperPath, journalPath }: HelperProcessOptions) {
  let recoveryProcess: ChildProcessWithoutNullStreams | null = null

  function exited(process: ChildProcessWithoutNullStreams): boolean {
    return process.exitCode !== null || process.signalCode !== null || process.pid === undefined
  }

  function waitForExit(process: ChildProcessWithoutNullStreams, budgetMs: number): Promise<boolean> {
    if (exited(process)) {
      return Promise.resolve(true)
    }

    return new Promise<boolean>(resolve => {
      const complete = (done: boolean): void => {
        clearTimeout(timer)
        process.removeListener('exit', onExit)
        resolve(done)
      }

      const onExit = (): void => complete(true)
      const timer = setTimeout(() => complete(false), budgetMs)
      timer.unref()
      process.once('exit', onExit)
    })
  }

  function launch(mode: 'host' | 'recover', handlers: HelperHandlers): ChildProcessWithoutNullStreams {
    const process = spawn(helperPath, [mode, '--journal', journalPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })

    const decoder = new TextDecoder('utf-8', { fatal: true })
    let buffer: Buffer | null = null
    let bufferBytes = 0
    let stderr = ''
    let failed = false

    const fail = (reason: string): void => {
      if (failed) {
        return
      }

      failed = true
      process.kill()
      handlers.failure(reason)
    }

    process.stderr.on('error', error => fail('Desktop helper diagnostics failed: ' + error.message))
    process.stderr.setEncoding('utf8')
    process.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-4096)
    })
    process.stdin.on('error', error => fail(`Desktop command channel failed: ${error.message}`))
    process.on('error', error => fail(`Desktop helper could not start: ${error.message}`))
    process.stdout.on('error', error => fail('Desktop helper output failed: ' + error.message))
    process.stdout.on('data', (chunk: Buffer) => {
      if (failed) {
        return
      }

      try {
        let start = 0

        while (start < chunk.length) {
          const newline = chunk.indexOf(10, start)
          const end = newline < 0 ? chunk.length : newline
          const bytes = bufferBytes + end - start

          if (bytes + 1 > MAX_HOST_SNAPSHOT_BYTES) {
            throw new Error('Desktop helper output exceeds 2 MiB')
          }

          const segment = chunk.subarray(start, end)

          if (!buffer && newline >= 0) {
            dispatch(segment)
          } else {
            if (!buffer || bytes > buffer.length) {
              const capacity = Math.min(MAX_HOST_SNAPSHOT_BYTES - 1, Math.max(bytes, (buffer?.length ?? 2048) * 2))
              const next = Buffer.allocUnsafe(capacity)

              buffer?.copy(next, 0, 0, bufferBytes)
              buffer = next
            }

            segment.copy(buffer, bufferBytes)
            bufferBytes = bytes

            if (newline >= 0) {
              dispatch(buffer.subarray(0, bufferBytes))
              buffer = null
              bufferBytes = 0
            }
          }

          start = end + 1
        }
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error))
      }
    })

    function dispatch(line: Buffer): void {
      const message = parseMessage(decoder.decode(line))

      if (
        line.length + 1 > MAX_HOST_CONTROL_BYTES &&
        message.event !== 'applications' &&
        !(
          message.event === undefined &&
          message.ok === true &&
          isRecord(message.result) &&
          Array.isArray(message.result.tasks)
        )
      ) {
        throw new Error('Desktop helper control output exceeds 64 KiB')
      }

      handlers.message(message)
    }

    process.once('close', (code, signal) => {
      if (!failed && bufferBytes > 0) {
        fail('Desktop helper output is incomplete')
      }

      if (!failed) {
        handlers.close(code, signal, stderr.trim())
      }
    })

    return process
  }

  function recoverJournal(): Promise<boolean> {
    if (process.platform !== 'win32') {
      return Promise.resolve(false)
    }

    if (recoveryProcess && !exited(recoveryProcess)) {
      return Promise.reject(new Error('Previous desktop recovery helper has not stopped'))
    }

    return new Promise<boolean>((resolve, reject) => {
      let restored: boolean | undefined
      let failing = false

      const fail = (reason: string): void => {
        if (failing) {
          return
        }

        failing = true
        clearTimeout(timer)

        if (!recovery.killed && !exited(recovery)) {
          recovery.kill()
        }

        void waitForExit(recovery, 2_000).then(stopped => {
          if (stopped) {
            recoveryProcess = null
          }

          reject(new Error(stopped ? reason : `${reason}; recovery helper could not be stopped`))
        })
      }

      const recovery = launch('recover', {
        failure: fail,
        message: message => {
          if (message.event === 'failure' && typeof message.reason === 'string') {
            throw new Error(message.reason)
          }

          if (message.event !== 'recovered' || typeof message.restored !== 'boolean' || restored !== undefined) {
            throw new Error('Desktop helper returned an invalid recovery result')
          }

          restored = message.restored
        },
        close: (code, _signal, stderr) => {
          if (failing) {
            return
          }

          clearTimeout(timer)
          recoveryProcess = null

          if (code === 0 && restored !== undefined) {
            resolve(restored)
          } else {
            reject(new Error(`Desktop shell recovery failed (${String(code)})${stderr ? `: ${stderr}` : ''}`))
          }
        }
      })

      const timer = setTimeout(() => {
        fail('Desktop shell recovery timed out')
      }, 8_000)

      timer.unref()

      recoveryProcess = recovery
      recovery.stdin.end()
    })
  }

  return {
    exited,
    launch,
    recoveryRunning: (): boolean => recoveryProcess !== null && !exited(recoveryProcess),
    recoverJournal,
    waitForExit
  }
}
