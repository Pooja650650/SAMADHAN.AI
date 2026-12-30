import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, it } from 'node:test'

const here = path.dirname(fileURLToPath(import.meta.url))
const frontend = path.resolve(here, '..', '..', 'src')
const load = (relative) => import(pathToFileURL(path.join(frontend, relative)).href)

const place = await load(path.join('user', 'placeLocationLogic.js'))

describe('placeLocationLogic: parsing map links and coordinates', () => {
  it('parses raw lat, lng pairs', () => {
    assert.deepEqual(place.parseLocationInput('19.1663, 77.3152'), {
      latitude: 19.1663,
      longitude: 77.3152,
      accuracyM: null,
      source: 'manual',
    })
    assert.deepEqual(place.parseLocationInput('19.1663 77.3152'), {
      latitude: 19.1663,
      longitude: 77.3152,
      accuracyM: null,
      source: 'manual',
    })
  })

  it('parses Google Maps URL formats', () => {
    assert.equal(
      place.parseLocationInput('https://www.google.com/maps/@19.16632,77.31524,17z')?.latitude,
      19.16632,
    )
    assert.equal(
      place.parseLocationInput('https://www.google.com/maps?q=19.1663,77.3152')?.longitude,
      77.3152,
    )
    assert.equal(
      place.parseLocationInput(
        'https://www.google.com/maps/place/Nanded/data=!3d19.1383!4d77.3210',
      )?.latitude,
      19.1383,
    )
  })

  it('parses OpenStreetMap URL formats', () => {
    assert.equal(
      place.parseLocationInput('https://www.openstreetmap.org/#map=17/19.1663/77.3152')?.longitude,
      77.3152,
    )
    assert.equal(
      place.parseLocationInput('https://www.openstreetmap.org/?mlat=19.1663&mlon=77.3152')?.latitude,
      19.1663,
    )
  })

  it('rejects invalid or out-of-range coordinates', () => {
    assert.equal(place.parseLocationInput(''), null)
    assert.equal(place.parseLocationInput('not a link'), null)
    assert.equal(place.parseLocationInput('99.5, 77.3'), null)
    assert.equal(place.parseLocationInput('19.1, 200.0'), null)
  })

  it('builds valid embed and Google Maps links', () => {
    assert.match(place.osmEmbedUrl(19.1663, 77.3152), /^https:\/\/www\.openstreetmap\.org\/export\/embed\.html\?/)
    assert.match(place.googleMapsUrl(19.1663, 77.3152), /^https:\/\/www\.google\.com\/maps\?q=19\.166300,77\.315200$/)
    assert.equal(place.formatCoords(19.16632, 77.31524), '19.16632, 77.31524')
  })
})
