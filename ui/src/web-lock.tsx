import { PinInput } from './pin-settings'
import { useSignal } from '@preact/signals'
import { useEffect, useRef } from 'preact/hooks'
import { App } from './app'
import { access, refreshAccess, setAccessToken } from './access'
import { message, post } from './api'
import { resetInventory, syncInventory } from './inventory/inventory-store'
import { resetNavigation, syncNavigation } from './navigation'
import { resetSearch, syncSearch } from './search'
import { connectStream, features, loadFeatures, snapshot } from './store'
import { rasterCells, type MapCell } from './map/colors'

export interface LockedMapData {
  x: number; z: number; width: number; height: number; originX: number; originZ: number
  dimension: number; position: { x: number; z: number }; cells: (MapCell | null)[]
}

/** Receives only a server-selected, clipped surface map; no controllers or private data sources. */
export function LockedMap () {
  const canvas = useRef<HTMLCanvasElement>(null)
  const visible = useSignal(false)
  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    let current: AbortController | null = null
    const clear = () => {
      visible.value = false
      const element = canvas.current
      element?.getContext('2d')?.clearRect(0, 0, element.width, element.height)
    }
    const load = async () => {
      const controller = current = new AbortController()
      const timeout = setTimeout(() => controller.abort(), 5000)
      try {
        const element = canvas.current!
        const bounds = element.getBoundingClientRect()
        const aspect = Math.max(0.05, Math.min(20, (bounds.width || window.innerWidth) / Math.max(1, bounds.height || window.innerHeight)))
        const response = await fetch('/api/lock/map?aspect=' + aspect.toFixed(5), { signal: controller.signal, cache: 'no-store' })
        if (!response.ok) throw new Error('Karte nicht verfügbar.')
        const { map }: { map: LockedMapData | null } = await response.json()
        if (stopped || current !== controller) return
        if (!map) { clear(); return }
        const raster = document.createElement('canvas')
        raster.width = map.width + 1; raster.height = map.height + 1
        rasterCells(raster.getContext('2d')!, map.cells, raster.width, null, null, map.dimension)
        element.width = map.width * 4; element.height = map.height * 4
        const context = element.getContext('2d')!
        context.imageSmoothingEnabled = false
        context.drawImage(raster, map.originX - map.x, map.originZ - map.z, map.width, map.height, 0, 0, element.width, element.height)
        visible.value = true
      } catch { if (!stopped) clear() } finally {
        clearTimeout(timeout)
        if (!stopped) timer = setTimeout(load, 1000)
      }
    }
    const resize = () => { current?.abort(); clear() }
    window.addEventListener('resize', resize)
    void load()
    return () => { stopped = true; clearTimeout(timer); current?.abort(); window.removeEventListener('resize', resize) }
  }, [])
  return <div class="absolute inset-0 pointer-events-none" aria-label="Gesperrte Bot-Karte">
    <canvas ref={canvas} class="w-full h-full" style={{ imageRendering: 'pixelated' }} />
    {visible.value && <span aria-label="Bot" class="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 text-xl leading-none">🤖</span>}
  </div>
}

function LockedPage ({ connectionError }: { connectionError: string }) {
  const asking = useSignal(false)
  const pin = useSignal('')
  const error = useSignal('')
  const pending = useSignal(false)
  const unlock = async (event: SubmitEvent) => {
    event.preventDefault()
    pending.value = true; error.value = ''
    try {
      const result = await post<{ token: string }>('/api/lock/unlock', { pin: pin.value })
      pin.value = ''
      setAccessToken(result.token)
      await refreshAccess()
    } catch (failure) { pin.value = ''; error.value = message(failure) } finally { pending.value = false }
  }
  return <main class="relative h-dvh overflow-hidden">
    <LockedMap />
    <div class="absolute top-3 right-3 max-w-[calc(100%-1.5rem)] w-72 flex flex-col items-end gap-2">
      <button type="button" class="btn btn-sm" disabled={!access.value} onClick={() => { asking.value = !asking.value; pin.value = ''; error.value = '' }}>Entsperren</button>
      {asking.value && <form class="card bg-base-100 shadow-lg w-full" onSubmit={unlock}>
        <div class="card-body p-4 gap-3">
          <h1 class="card-title text-base">WebUI entsperren</h1>
          <PinInput label="PIN" value={pin.value} change={value => { pin.value = value }} />
          {error.value && <p role="alert" class="text-sm text-error">{error.value}</p>}
          <button type="submit" class="btn btn-primary" disabled={pending.value}>{pending.value ? 'Wird geprüft …' : 'Freigeben'}</button>
        </div>
      </form>}
      {(access.value?.error || connectionError) && <p role="alert" class="bg-base-100 rounded-box p-3 text-sm">{access.value?.error || connectionError}</p>}
    </div>
  </main>
}

/** Starts private feeds only after checking access; reloads always start without a page token. */
export function AccessApp ({ version }: { version: string }) {
  const connectionError = useSignal('')
  const authorized = access.value?.authorized === true
  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try { await refreshAccess(); if (!stopped) connectionError.value = '' }
      catch { if (!stopped) connectionError.value = 'Verbindung zur WebUI unterbrochen.' }
      finally { if (!stopped) timer = setTimeout(poll, 2000) }
    }
    void poll()
    return () => { stopped = true; clearTimeout(timer) }
  }, [])
  useEffect(() => {
    document.documentElement.classList.toggle('webui-locked', !authorized)
    if (!authorized) return
    const abort = new AbortController()
    const stop = [connectStream(), syncNavigation(), syncSearch(), syncInventory()]
    void loadFeatures(abort.signal)
    return () => {
      abort.abort()
      for (const dispose of stop) dispose()
      snapshot.value = null; features.value = null
      resetNavigation(); resetSearch(); resetInventory()
    }
  }, [authorized])
  return authorized ? <App version={version} /> : <LockedPage connectionError={connectionError.value} />
}
