// Install the WebRTC classes before PeerJS checks for browser support.
import * as webrtc from '@webrtc-node/webrtc'

Object.assign(globalThis, {
  RTCPeerConnection: webrtc.RTCPeerConnection,
  RTCSessionDescription: webrtc.RTCSessionDescription,
  RTCIceCandidate: webrtc.RTCIceCandidate,
  RTCDataChannel: webrtc.RTCDataChannel,
})
