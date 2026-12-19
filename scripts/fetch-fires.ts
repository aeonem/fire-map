import { mkdir, writeFile } from "node:fs/promises"
import { fromUrl, type GeoTIFFImage } from "geotiff"
import { PNG } from "pngjs"

type Fire = {
    latitude: number
    longitude: number
    frp: number
    confidence: string
    satellite: string
    detectedAt: string,
    landCover: LandCoverGroup,
    elevation: number | null
}

type LandCoverGroup = "woodland" | "grassland" | "agricultural" | "other" | "unknown"

const LAND_COVER_GROUPS : Record<number, LandCoverGroup> = {
    10: "woodland",
    20: "woodland",
    30: "grassland",
    40: "agricultural",
    50: "other" ,
    60: "other",
    70: "other",
    80: "other",
    90: "grassland",
    95: "woodland",
    100: "grassland" 
}

// Only handles the northern and eastern hemispheres (N/E).
// Our bounding box is entirely within them.
function worldCoverTileName(lat: number, lon: number): string{
    const latTile = Math.floor(lat / 3) * 3
    const lonTile = Math.floor(lon / 3) * 3
    return `ESA_WorldCover_10m_2021_v200_N${String(latTile).padStart(2, "0")}E${String(lonTile).padStart(3, "0")}_Map.tif`
}

// Converts a geographic coordinate to Web Mercator tile coordinates.
// The integer part is the tile; the fractional part is the position inside it.
function lonLatToTile(lon: number, lat: number, zoom: number) {
    const n = 2 ** zoom
    const latRad = (lat * Math.PI) / 180

    const x = ((lon + 180) / 360) * n
    const y = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n

    return { x, y }
}

console.log(lonLatToTile(35, 39, 6))

const WORLDCOVER_BASE_URL = "https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map"
const tileCache = new Map<string, Promise<GeoTIFFImage>>()

function openTile(name: string): Promise<GeoTIFFImage> {
    let tile = tileCache.get(name)
    if (!tile) {
        tile = fromUrl(`${WORLDCOVER_BASE_URL}/${name}`).then((tiff) => tiff.getImage())
        tileCache.set(name, tile)
    }
    return tile
}

const WOODLAND_THRESHOLD = 0.2

function classifyWindow(pixels: Uint8Array): LandCoverGroup {
    const groupCounts: Record<LandCoverGroup, number> = {
        woodland: 0,
        grassland: 0,
        agricultural: 0,
        other: 0,
        unknown: 0,
    }

    for (const code of pixels) {
        const group = LAND_COVER_GROUPS[code] ?? "unknown"
        groupCounts[group] += 1
    }

    const woodlandShare = groupCounts.woodland / pixels.length
    if (woodlandShare >= WOODLAND_THRESHOLD) {
        return "woodland"
    }

    let winner: LandCoverGroup = "unknown"
    for (const group of ["woodland","grassland" ,"agricultural", "other", "unknown"] as const) {
        if (groupCounts[group] > groupCounts[winner]) {
            winner = group
        }
    }
    return winner
}

async function getLandCover(lat: number, lon: number): Promise<LandCoverGroup> {
    try {
        const image = await openTile(worldCoverTileName(lat, lon))
        const [originLon, originLat] = image.getOrigin()
        const [resLon, resLat] = image.getResolution()

        const x = Math.floor((lon - originLon) / resLon)
        const y = Math.floor((lat - originLat) / resLat)

        const half = 20
        const window = [
            Math.max(0, x - half),
            Math.max(0, y - half),
            Math.min(image.getWidth(), x + half),
            Math.min(image.getHeight(), y + half),
        ]

        const rasters = await image.readRasters({ window })
        return classifyWindow(rasters[0] as Uint8Array)
    } catch (error) {
        console.error(`Land cover lookup failed at ${lat}, ${lon}:`, error)
        return "unknown"
    }
}

const TERRAIN_ZOOM = 12
const TERRAIN_BASE_URL = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium"
const terrainCache = new Map<string, Promise<PNG>>()

function openTerrainTile(x: number, y: number): Promise<PNG> {
    const key = `${x}/${y}`
    let tile = terrainCache.get(key)
    if (!tile) {
        tile = fetch(`${TERRAIN_BASE_URL}/${TERRAIN_ZOOM}/${x}/${y}.png`)
            .then(async (response) => {
                if (!response.ok) {
                    throw new Error(`Terrain tile ${key} failed: ${response.status}`)
                }
                return PNG.sync.read(Buffer.from(await response.arrayBuffer()))
            })
        terrainCache.set(key, tile)
    }
    return tile
}

async function getElevation(lat: number, lon: number): Promise<number | null> {
    try {
        const tile = lonLatToTile(lon, lat, TERRAIN_ZOOM)
        const tileX = Math.floor(tile.x)
        const tileY = Math.floor(tile.y)
        const px = Math.floor((tile.x - tileX) * 256)
        const py = Math.floor((tile.y - tileY) * 256)

        const png = await openTerrainTile(tileX, tileY)
        const i = (py * png.width + px) * 4
        const elevation = png.data[i] * 256 + png.data[i + 1] + png.data[i + 2] / 256 - 32768

        return Math.round(elevation)
    } catch (error) {
        console.error(`Elevation lookup failed at ${lat}, ${lon}:`, error)
        return null
    }
}

function toIsoTime(date: string, time: string): string{
    const fullTime = time.padStart(4, "0")
    const hour = fullTime.slice(0, 2)
    const minute = fullTime.slice(2, 4)

    return `${date}T${hour}:${minute}:00Z`
}

function toFire(row: Record<string, string>): Fire {
    return {
        latitude: Number(row.latitude),
        longitude: Number(row.longitude),
        frp: Number(row.frp),
        confidence: row.confidence,
        satellite: row.satellite,
        detectedAt: toIsoTime(row.acq_date, row.acq_time),
        landCover: "unknown",
        elevation: null
    }
}

function toFeature(fire: Fire) {
    return {
        type: "Feature",
        geometry: {
            type: "Point",
            coordinates: [fire.longitude, fire.latitude]
        },
        properties: {
            frp: fire.frp,
            confidence: fire.confidence,
            satellite: fire.satellite,
            detectedAt: fire.detectedAt,
            landCover: fire.landCover,
            elevation: fire.elevation
        }
    }
}

const MAP_KEY = process.env.FIRMS_MAP_KEY

if(!MAP_KEY){
    throw new Error("Couldn't find FIRMS_MAP_KEY")
}

async function fetchFires(source: string): Promise<Fire[]> {
    const url = `https://firms.modaps.eosdis.nasa.gov/api/area/csv/${MAP_KEY}/${source}/26,36,45,42/2`

    const response = await fetch(url)
    if(!response.ok) {
        throw new Error(`FIRMS REQUEST FAILED: ${response.status} ${source}`)
    }

    const text = await response.text()
    const lines = text.trim().split("\n")

    const [headerLine, ...dataLines] = lines
    const headers = headerLine.split(",")

    const rows = dataLines.map((line) => {
        const values = line.split(",")
        const row: Record<string, string> = {}
        headers.forEach((header, idx) => {
            row[header] = values[idx]
        })
        return row
    })

    return rows.map(toFire)
}

const SOURCES = ["VIIRS_NOAA20_NRT", "VIIRS_NOAA21_NRT","VIIRS_SNPP_NRT"]

const allFires: Fire[] = []
const failed: string[] = []

for(const source of SOURCES) {
    try{
        const fires = await fetchFires(source)
        console.log(`${source}: ${fires.length} detections`)
        allFires.push(...fires)
    } catch (error) {
        console.error(`${source} failed:`, error)
        failed.push(source)
    }
}

if(failed.length === SOURCES.length) {
    throw new Error("All sources failed; not writing any data")
}

for (const fire of allFires) {
    fire.landCover = await getLandCover(fire.latitude, fire.longitude)
    fire.elevation = await getElevation(fire.latitude, fire.longitude)
}

const landCoverStats: Record<LandCoverGroup, number> = { woodland: 0, grassland: 0,agricultural: 0, other: 0, unknown: 0 }
for (const fire of allFires) {
    landCoverStats[fire.landCover] += 1
}
console.log("Land cover:", landCoverStats)

const geojson = {
    type: "FeatureCollection",
    features: allFires.map(toFeature),
    generatedAt: new Date().toISOString()
}

await mkdir("public/data", { recursive: true })
await writeFile("public/data/fires.geojson", JSON.stringify(geojson))

console.log(`Wrote ${allFires.length} fires to public/data/fires.geojson`);