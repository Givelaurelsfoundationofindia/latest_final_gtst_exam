require("dotenv").config({ quiet: true });
const appId = process.env.CLOUDFLARE_REALTIME_APP_ID;
const token = process.env.CLOUDFLARE_REALTIME_API_TOKEN;
if (!appId || !token) {
  console.error("Set CLOUDFLARE_REALTIME_APP_ID and CLOUDFLARE_REALTIME_API_TOKEN in environment before running test_cf_api.cjs");
  process.exit(1);
}

const sampleSdpOffer = [
  "v=0",
  "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "a=group:BUNDLE 0",
  "a=msid-semantic: WMS",
  "m=video 9 UDP/TLS/RTP/SAVPF 96",
  "c=IN IP4 0.0.0.0",
  "a=rtcp:9 IN IP4 0.0.0.0",
  "a=ice-ufrag:testufrag",
  "a=ice-pwd:testpassword1234567890abcdef",
  "a=ice-options:trickle",
  "a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF",
  "a=setup:actpass",
  "a=mid:0",
  "a=sendonly",
  "a=rtcp-mux",
  "a=rtpmap:96 VP8/90000",
  ""
].join("\r\n");

async function testPull() {
  console.log("--- STEP 1: Student Session (Publisher) ---");
  const sRes = await fetch(`https://rtc.live.cloudflare.com/v1/apps/${appId}/sessions/new`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${token}` }
  });
  const { sessionId: studentSessionId } = await sRes.json();
  console.log("Student Session ID:", studentSessionId);

  const tRes = await fetch(`https://rtc.live.cloudflare.com/v1/apps/${appId}/sessions/${studentSessionId}/tracks/new`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      sessionDescription: {
        type: "offer",
        sdp: sampleSdpOffer
      },
      tracks: [
        {
          location: "local",
          mid: "0",
          trackName: "camera"
        }
      ]
    })
  });
  const tData = await tRes.json();
  console.log("Student track published successfully. HTTP:", tRes.status);

  console.log("\n--- STEP 2: Admin Session (Subscriber) ---");
  const aRes = await fetch(`https://rtc.live.cloudflare.com/v1/apps/${appId}/sessions/new`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${token}` }
  });
  const { sessionId: adminSessionId } = await aRes.json();
  console.log("Admin Session ID:", adminSessionId);

  console.log("Admin pulling student's camera track...");
  const pullRes = await fetch(`https://rtc.live.cloudflare.com/v1/apps/${appId}/sessions/${adminSessionId}/tracks/new`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      tracks: [
        {
          location: "remote",
          sessionId: studentSessionId,
          trackName: "camera"
        }
      ]
    })
  });
  console.log("Pull HTTP status:", pullRes.status);
  const pullData = await pullRes.json();
  console.log("Pull response:", JSON.stringify(pullData, null, 2));
}

testPull().catch(console.error);
