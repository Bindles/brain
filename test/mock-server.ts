/** Runs the fake upstream on its own so you can poke the gateway by hand. */
import { startMock } from "./mock"

const server = startMock(Number(process.env.MOCK_PORT ?? 9911))
console.log(`mock upstream listening on ${server.url}`)
