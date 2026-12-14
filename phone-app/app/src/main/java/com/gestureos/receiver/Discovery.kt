package com.gestureos.receiver

import android.util.Log
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.NetworkInterface
import java.net.SocketTimeoutException
import kotlin.concurrent.thread

/**
 * Finding the ward computer without anyone typing an address.
 *
 * One UDP packet is thrown at the whole network; the GestureOS server answers
 * with the port it is listening on. The address we use is the one the reply
 * physically came from, never one it names — a laptop with Wi-Fi, a VPN and a
 * tethered phone will happily list three addresses, only one of which this
 * phone can reach, and the packet's own source is by definition the one that
 * works.
 *
 * Everything here is best-effort. Networks that filter broadcast, a phone on
 * mobile data, a ward with no server running: all of them simply return null,
 * and the page then takes the internet road, which needs no address at all.
 */
object Discovery {

    /** Must match server/discover.js. */
    private const val PORT = 41234
    private const val PROBE = "GESTUREOS?"
    private const val REPLY = "GESTUREOS!"
    private const val TAG = "Discovery"

    /**
     * Look for a ward server. Blocking — call it off the main thread.
     *
     * @return an origin such as `http://10.10.3.11:8080`, or null.
     */
    fun find(timeoutMs: Int = 900): String? {
        var sock: DatagramSocket? = null
        return try {
            sock = DatagramSocket().apply {
                broadcast = true
                soTimeout = timeoutMs
            }
            val probe = PROBE.toByteArray()
            for (target in targets()) {
                runCatching { sock.send(DatagramPacket(probe, probe.size, target, PORT)) }
            }

            val buf = ByteArray(2048)
            val deadline = System.currentTimeMillis() + timeoutMs
            while (System.currentTimeMillis() < deadline) {
                val packet = DatagramPacket(buf, buf.size)
                try {
                    sock.receive(packet)
                } catch (_: SocketTimeoutException) {
                    break
                }
                val text = String(packet.data, packet.offset, packet.length)
                if (!text.startsWith(REPLY)) continue
                val body = runCatching { JSONObject(text.removePrefix(REPLY)) }.getOrNull() ?: continue
                val port = body.optInt("port", 0).takeIf { it > 0 } ?: continue
                val scheme = body.optString("scheme", "http").ifBlank { "http" }
                val host = packet.address?.hostAddress ?: continue
                return "$scheme://$host:$port"
            }
            null
        } catch (e: Exception) {
            Log.d(TAG, "no ward server found: ${e.message}")
            null
        } finally {
            runCatching { sock?.close() }
        }
    }

    /** Run [find] off the main thread and hand the result back on it. */
    fun findAsync(timeoutMs: Int = 900, then: (String?) -> Unit) {
        thread(isDaemon = true, name = "gestureos-discovery") { then(find(timeoutMs)) }
    }

    /**
     * Where to send the probe.
     *
     * 255.255.255.255 is the obvious one and is quietly dropped by a fair few
     * Android builds, so every interface's own broadcast address is used as
     * well — that is the one that actually reaches a ward's access point.
     */
    private fun targets(): List<InetAddress> {
        val out = mutableListOf<InetAddress>()
        runCatching { out.add(InetAddress.getByName("255.255.255.255")) }
        runCatching {
            for (nif in NetworkInterface.getNetworkInterfaces()) {
                if (!nif.isUp || nif.isLoopback) continue
                for (addr in nif.interfaceAddresses) {
                    addr.broadcast?.let { out.add(it) }
                }
            }
        }
        return out
    }
}
