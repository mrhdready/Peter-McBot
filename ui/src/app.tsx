import { JobsTab } from './jobs/jobs-tab'
import { MapTab } from './map/map-tab'
import { MapView } from './map/map-view'
import { StatusBar } from './status-bar'
import { StatusTab } from './status-tab'
import { TABS, selectTab, tab, type Tab } from './store'

const TAB_INFO: Record<Tab, { label: string, icon: string }> = {
  status: { label: 'Status', icon: '📊' },
  map: { label: 'Karte', icon: '🗺️' },
  jobs: { label: 'Jobs', icon: '🛠️' },
  inventory: { label: 'Inventar', icon: '🎒' },
  more: { label: 'Mehr', icon: '☰' }
}

// Placeholders until the tabs are built (steps 6–7 in docs/UI_KONZEPT.md).
function Placeholder ({ title, step }: { title: string, step: number | string }) {
  return (
    <div class="p-4">
      <h2 class="text-lg font-semibold">{title}</h2>
      <p class="text-base-content/70">Folgt in Schritt {step}.</p>
    </div>
  )
}

function Panel ({ version }: { version: string }) {
  switch (tab.value) {
    case 'status': return <StatusTab />
    case 'map': return <MapTab />
    case 'jobs': return <JobsTab />
    case 'inventory': return <Placeholder title="Inventar" step={6} />
    case 'more': return (
      <div>
        <Placeholder title="Mehr" step={7} />
        <div class="px-4 flex items-center gap-3">
          <span class="badge badge-ghost">@{version}</span>
          <a class="link" href="/">Zur bisherigen Oberfläche</a>
        </div>
      </div>
    )
  }
}

/**
 * Phone: one full-screen view per tab and a dock at the bottom.
 * Laptop (lg): the map stays in the centre, the tabs sit on top of a sidebar on the right.
 */
export function App ({ version }: { version: string }) {
  const current = tab.value
  return (
    <div class="flex flex-col h-dvh bg-base-200">
      <StatusBar />
      <div class="flex flex-1 min-h-0 pb-[calc(4rem+env(safe-area-inset-bottom))] lg:pb-0">
        <section aria-label="Karte" class={`relative flex-1 min-w-0 ${current === 'map' ? 'block' : 'hidden'} lg:block`}>
          <MapView />
        </section>
        <aside class={`w-full lg:w-96 lg:shrink-0 bg-base-100 lg:border-l border-base-300 overflow-y-auto ${current === 'map' ? 'hidden lg:block' : ''}`}>
          <div role="tablist" class="tabs tabs-border hidden lg:flex sticky top-0 bg-base-100 z-10">
            {TABS.map(id => (
              <button type="button" role="tab" key={id} aria-selected={current === id} class={`tab ${current === id ? 'tab-active' : ''}`} onClick={() => selectTab(id)}>
                {TAB_INFO[id].label}
              </button>
            ))}
          </div>
          <Panel version={version} />
        </aside>
      </div>
      <nav class="dock lg:hidden" aria-label="Bereiche">
        {TABS.map(id => (
          <button type="button" key={id} aria-current={current === id ? 'page' : undefined} class={current === id ? 'dock-active' : ''} onClick={() => selectTab(id)}>
            <span aria-hidden="true" class="text-lg leading-none">{TAB_INFO[id].icon}</span>
            <span class="dock-label">{TAB_INFO[id].label}</span>
          </button>
        ))}
      </nav>
    </div>
  )
}
