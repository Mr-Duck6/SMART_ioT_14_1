import json
import math
import os
import random
import signal
import time
from datetime import datetime, timezone

import paho.mqtt.client as mqtt

HOST = os.getenv("MQTT_HOST", "localhost")
PORT = int(os.getenv("MQTT_PORT", "1883"))
PREFIX = os.getenv("MQTT_TOPIC_PREFIX", "edgepredict").strip("/")
INTERVAL = float(os.getenv("SAMPLE_INTERVAL", "2"))
TARGET = float(os.getenv("TARGET_VALUE", "65"))
INITIAL = float(os.getenv("INITIAL_VALUE", "50"))

running = True
control_output = 0.0
process_value = INITIAL
sequence = 0
connected = False


def stop(*_):
    global running
    running = False


signal.signal(signal.SIGINT, stop)
signal.signal(signal.SIGTERM, stop)


def on_connect(client, userdata, flags, reason_code, properties):
    global connected
    connected = reason_code == 0
    print(f"[MQTT] connected={connected}, reason={reason_code}", flush=True)
    if connected:
        client.subscribe(f"{PREFIX}/control", qos=0)


def on_message(client, userdata, message):
    global control_output
    try:
        raw = message.payload.decode("utf-8").strip()
        if raw.startswith("{"):
            raw = json.loads(raw).get("control_output", 0)
        value = float(raw)
        control_output = max(-1.0, min(1.0, value))
        print(f"[CONTROL] received control_output={control_output:.3f}", flush=True)
    except Exception as exc:
        print(f"[CONTROL] invalid command: {exc}", flush=True)


client = mqtt.Client(
    mqtt.CallbackAPIVersion.VERSION2,
    client_id="edgepredict-simulator",
    protocol=mqtt.MQTTv311,
)
client.on_connect = on_connect
client.on_message = on_message
client.reconnect_delay_set(min_delay=1, max_delay=15)

while running:
    try:
        client.connect(HOST, PORT, keepalive=30)
        break
    except OSError as exc:
        print(f"[MQTT] waiting for broker: {exc}", flush=True)
        time.sleep(3)

if running:
    client.loop_start()

print("[SIM] Universal process simulator started", flush=True)
print(f"[SIM] initial={INITIAL}, target={TARGET}, interval={INTERVAL}s", flush=True)

try:
    while running:
        if connected:
            sequence += 1
            disturbance = 0.35 * math.sin(sequence / 9.0)
            noise = random.gauss(0.0, 0.12)
            process_value += 0.10 * (control_output * 30.0 - (process_value - 50.0))
            process_value += disturbance + noise

            payload = {
                "sequence": sequence,
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "process_value": round(process_value, 4),
                "target_value": TARGET,
                "control_output": round(control_output, 4),
                "sensor_quality": "good",
                "disturbance": round(disturbance, 4),
            }
            client.publish(f"{PREFIX}/telemetry", json.dumps(payload), qos=0, retain=False)
            print(
                f"[SIM] #{sequence:04d} value={process_value:7.2f} "
                f"target={TARGET:.1f} control={control_output:+.3f}",
                flush=True,
            )
        time.sleep(INTERVAL)
finally:
    client.loop_stop()
    client.disconnect()
    print("[SIM] stopped", flush=True)
