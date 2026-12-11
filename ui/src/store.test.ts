import { afterEach, expect, test, vi } from 'vitest'
import { connectStream, selectTab, snapshot, stream, tab } from './store'

// Minimal EventSource stand-in: the test drives its handlers directly.
class FakeSource {
  static opened: FakeSource[] = []
  readyState = 0
  closed = false
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  constructor (readonly url: string) { FakeSource.opened.push(this) }
  close () { this.closed = true; this.readyState = 2 }
}
const open = (url: string) => new FakeSource(url) as unknown as EventSource

afterEach(() => { FakeSource.opened = []; snapshot.value = null; vi.useRealTimers() })

test('ein Snapshot öffnet den Stream, kaputtes JSON behält den letzten Stand', () => {
  const stop = connectStream(open)
  const source = FakeSource.opened[0]
  expect(source.url).toBe('/api/stream')
  expect(stream.value).toBe('connecting')
  source.onmessage!({ data: JSON.stringify({ status: 'spawned' }) })
  expect(stream.value).toBe('open')
  expect(snapshot.value?.status).toBe('spawned')
  source.onmessage!({ data: '{kaputt' })
  expect(snapshot.value?.status).toBe('spawned')
  stop()
  expect(source.closed).toBe(true)
})

test('ein Netzfehler überlässt die Wiederverbindung dem Browser, ein geschlossener Stream startet nach 5 s neu', () => {
  vi.useFakeTimers()
  const stop = connectStream(open)
  const first = FakeSource.opened[0]
  first.onerror!()
  expect(stream.value).toBe('connecting')
  expect(FakeSource.opened).toHaveLength(1)
  first.readyState = 2
  first.onerror!()
  expect(stream.value).toBe('closed')
  vi.advanceTimersByTime(4999)
  expect(FakeSource.opened).toHaveLength(1)
  vi.advanceTimersByTime(1)
  expect(FakeSource.opened).toHaveLength(2)
  expect(stream.value).toBe('connecting')
  stop()
  expect(FakeSource.opened[1].closed).toBe(true)
})

test('der gewählte Tab wird pro Browser gemerkt', () => {
  selectTab('jobs')
  expect(tab.value).toBe('jobs')
  expect(localStorage.getItem('ui.tab')).toBe('jobs')
  selectTab('status')
})
