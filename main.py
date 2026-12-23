import os
import time
import requests
from flask import Flask
from threading import Thread

TOKEN = os.environ.get("MTI3OTA5OTM0MzQ1NDA3Njk1OA.GEz_C2.CWD0oS0cl5EUbn2FvfVZAhsiL8m70q3rDoYOcc")
CHANNEL_ID = os.environ.get("1585073425540583630")
MESAJ = os.environ.get("MESAJ", "# 0 LO")
BEKLEME_SURESI = int(os.environ.get("BEKLEME_SURESI", 30))

app = Flask(__name__)

@app.route('/')
def home():
    return "Bot aktif!"

def run_web():
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 10000)))

def mesaj_at():
    # Resmi bot kullanıyorsanız TOKEN başına "Bot " ekleyin: f"Bot {TOKEN}"
    headers = {"Authorization": TOKEN, "Content-Type": "application/json"}
    url = f"https://discord.com{CHANNEL_ID}/messages"
    
    while True:
        if TOKEN and CHANNEL_ID:
            requests.post(url, headers=headers, json={"content": MESAJ})
        time.sleep(BEKLEME_SURESI)

if __name__ == "__main__":
    Thread(target=run_web).start()
    mesaj_at()
