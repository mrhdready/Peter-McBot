import { useSignal } from '@preact/signals'
import { selectTarget } from '../navigation'
import { blockIds, clearSearch, itemDistance, itemFilter, searchBlocks, searchError, searchResult, searchTab, searching, summary, visibleItems } from '../search'
import { snapshot } from '../store'

const short = (id: string) => id.replace(/^minecraft:/, '')

function BlockSearch () {
  const block = useSignal('minecraft:diamond_ore')
  const limit = useSignal('50')
  const ready = snapshot.value?.status === 'spawned' && snapshot.value.coverage?.ready === true
  const result = searchResult.value
  const submit = (event: Event) => {
    event.preventDefault()
    const count = Number(limit.value)
    void searchBlocks(block.value, Number.isInteger(count) && count >= 1 && count <= 100 ? count : 50)
  }
  return (
    <>
      <form class="space-y-2" onSubmit={submit} aria-label="Blocksuche">
        <input class="input input-sm w-full" list="block-ids" maxLength={110} required aria-label="Block-ID" autoComplete="off"
          value={block.value} onInput={event => { block.value = event.currentTarget.value }} />
        <datalist id="block-ids">{blockIds.value.map(id => <option key={id} value={id} />)}</datalist>
        <div class="flex items-center gap-2">
          <label class="text-sm" for="search-limit">Max. Treffer</label>
          <input id="search-limit" class="input input-sm w-20" type="number" min={1} max={100} required value={limit.value} onInput={event => { limit.value = event.currentTarget.value }} />
          <button type="submit" class="btn btn-primary btn-sm" disabled={!ready || searching.value}>{searching.value ? 'Sucht …' : 'Suchen'}</button>
          <button type="button" class="btn btn-ghost btn-sm" disabled={!result && !searching.value && !searchError.value} onClick={clearSearch}>Zurücksetzen</button>
        </div>
      </form>
      {searchError.value && <p role="alert" class="text-sm text-error">{searchError.value}</p>}
      {result && (
        <>
          <p class="text-sm" role="status">{summary(result)}</p>
          {result.hits.length > 0 && (
            <ul class="divide-y divide-base-300 max-h-64 overflow-y-auto" aria-label="Suchtreffer">
              {result.hits.map(hit => (
                <li key={`${hit.x}:${hit.y}:${hit.z}`} class="flex items-center gap-2 py-1.5">
                  <span class="flex-1 text-sm tabular-nums">X: {hit.x}, Y: {hit.y}, Z: {hit.z} <span class="text-base-content/70">· {Math.round(hit.distance)} Blöcke</span></span>
                  <button type="button" class="btn btn-sm" aria-label={`X: ${hit.x}, Y: ${hit.y}, Z: ${hit.z} als Ziel wählen`} onClick={() => selectTarget(hit.x, hit.z, short(result.blockId))}>Ziel</button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </>
  )
}

function ItemSearch () {
  const items = visibleItems.value
  const spawned = snapshot.value?.status === 'spawned'
  return (
    <>
      <input class="input input-sm w-full" maxLength={110} placeholder="Item-ID, leer: alle" aria-label="Item-ID" autoComplete="off"
        value={itemFilter.value} onInput={event => { itemFilter.value = event.currentTarget.value }} />
      <p class="text-sm text-base-content/70" role="status">
        {spawned ? `${items.length} bekannte Drops. Nur vom Server gemeldete Items; keine vollständige Umgebungssuche.` : 'Nicht verbunden.'}
      </p>
      {items.length > 0 && (
        <ul class="divide-y divide-base-300 max-h-64 overflow-y-auto" aria-label="Bekannte Drops">
          {items.map(item => (
            <li key={item.id} class="flex items-center gap-2 py-1.5">
              <span class="flex-1 text-sm tabular-nums">📦 {short(item.name)} ×{item.count} <span class="text-base-content/70">· {Math.round(itemDistance(item))} Blöcke</span></span>
              <button type="button" class="btn btn-sm" aria-label={`${short(item.name)} als Ziel wählen`} onClick={() => selectTarget(Math.floor(item.x), Math.floor(item.z), short(item.name))}>Ziel</button>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

/** Block search and known drops; the map pins whichever tab is open. */
export function SearchSection () {
  const current = searchTab.value
  return (
    <>
      <div role="tablist" class="tabs tabs-box tabs-sm" aria-label="Suchart">
        <button type="button" role="tab" aria-selected={current === 'blocks'} class={`tab ${current === 'blocks' ? 'tab-active' : ''}`} onClick={() => { searchTab.value = 'blocks' }}>⛏️ Blöcke</button>
        <button type="button" role="tab" aria-selected={current === 'items'} class={`tab ${current === 'items' ? 'tab-active' : ''}`} onClick={() => { searchTab.value = 'items' }}>📦 Drops</button>
      </div>
      {current === 'blocks' ? <BlockSearch /> : <ItemSearch />}
    </>
  )
}
