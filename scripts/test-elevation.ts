import { PNG } from "pngjs"

// Copied from fetch-fires.ts for this experiment
function lonLatToTile(lon: number, lat: number, zoom: number) {
    const n = 2 ** zoom
    const latRad = (lat * Math.PI) / 180
    const x = ((lon + 180) / 360) * n
    const y = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n
    return { x, y }
}

// Mount Erciyes summit: a place whose height we know
const lat = 38.531
const lon = 35.447
const zoom = 12

// 1. Which tile, and where inside it?
const tile = lonLatToTile(lon, lat, zoom)
const tileX = Math.floor(tile.x)
const tileY = Math.floor(tile.y)
const px = Math.floor((tile.x - tileX) * 256)
const py = Math.floor((tile.y - tileY) * 256)
console.log("Tile:", zoom, tileX, tileY, "Pixel:", px, py)

// 2. Download the tile
const url = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${zoom}/${tileX}/${tileY}.png`
const response = await fetch(url)
const buffer = Buffer.from(await response.arrayBuffer())

// 3. Decode the PNG
const png = PNG.sync.read(buffer)

// 4. Read the pixel and decode the height
const i = (py * png.width + px) * 4
const r = png.data[i]
const g = png.data[i + 1]
const b = png.data[i + 2]
const elevation = r * 256 + g + b / 256 - 32768

console.log("RGB:", r, g, b)
console.log("Elevation:", Math.round(elevation), "m")