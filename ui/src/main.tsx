import { render } from 'preact'
import { App } from './app'
import { syncInventory } from './inventory/inventory-store'
import { syncNavigation } from './navigation'
import { syncSearch } from './search'
import { connectStream, loadFeatures } from './store'
import './style.css'

declare const __VERSION__: string

connectStream()
void loadFeatures()
syncNavigation()
syncSearch()
syncInventory()
render(<App version={__VERSION__} />, document.getElementById('app')!)
