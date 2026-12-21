// Minimal in-process MQTT broker for local development and demos (not for production; use Mosquitto).
//   npm run broker            # listens on 1883
import { createServer } from 'node:net';
import { Aedes } from 'aedes';

const port = Number(process.env.BROKER_PORT || 1883);
const broker = await Aedes.createBroker();
createServer(broker.handle).listen(port, () => console.log(`dev MQTT broker on mqtt://localhost:${port}`));
broker.on('client', (c) => console.log(`+ ${c.id}`));
broker.on('clientDisconnect', (c) => console.log(`- ${c.id}`));
