import { render } from 'preact'
import { AccessApp } from './web-lock'
import './style.css'

declare const __VERSION__: string

render(<AccessApp version={__VERSION__} />, document.getElementById('app')!)
