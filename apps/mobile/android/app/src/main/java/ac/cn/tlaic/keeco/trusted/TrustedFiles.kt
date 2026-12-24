package ac.cn.tlaic.keeco.trusted

import android.util.Base64
import android.system.Os
import android.system.OsConstants
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.security.MessageDigest

/** App-private artifact bytes. IDs, ownership and publication stay with ArtifactService. */
class TrustedFiles(databasePath: String) {
    private val root = File(databasePath + ".attachments").absoluteFile
    private val readers = mutableMapOf<Int, RandomAccessFile>()
    private var sequence = 0
    private var disposed = false
    private val uuid = "[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
    init { require(root.canonicalPath == root.path); check(root.mkdirs() || root.isDirectory) }
    private fun staging(id: String): String { require(id.matches(Regex(uuid))); return "staging/$id.part" }
    private fun blob(key: String): String {
        require(key.matches(Regex("objects/[0-9a-f]{2}/[0-9a-f]{2}/[0-9a-f]{64}(\\.$uuid)?")))
        val hash = key.substringAfterLast('/').substringBefore('.')
        require(key.substring(8, 10) == hash.substring(0, 2) && key.substring(11, 13) == hash.substring(2, 4))
        return key
    }
    private fun file(key: String): File {
        val value = File(root, key)
        require(value.canonicalPath == value.absolutePath && value.canonicalPath.startsWith(root.path + File.separator))
        return value
    }
    private fun inspect(value: File): Map<String, Any>? {
        if (!value.exists()) return null
        val digest = MessageDigest.getInstance("SHA-256"); var size = 0L
        FileInputStream(value).use { input -> val buffer = ByteArray(65536); while (true) { val count = input.read(buffer); if (count < 0) break; digest.update(buffer, 0, count); size += count } }
        return mapOf("digestHex" to digest.digest().joinToString("") { "%02x".format(it) }, "sizeBytes" to size)
    }
    @Synchronized fun call(operation: String, payload: String): String = try {
        require(payload.length <= 100000)
        val input = TrustedWire.parseFacility(payload, 100000) as? Map<*, *> ?: error("invalid")
        val value = dispatch(operation, input)
        TrustedWire.write(mapOf("value" to value))
    } catch (_: Exception) { "{\"error\":\"private_file_unavailable\"}" }
    private fun dispatch(operation: String, input: Map<*, *>): Any? {
        if (operation == "dispose") { close(); return null }; check(!disposed)
        fun text(key: String) = input[key] as? String ?: error("invalid")
        when (operation) {
            "workspace.supported" -> return true
            "workspace.prepare", "workspace.discard" -> {
                val owner = text("owner")
                val leaf = text("leaf")
                require(owner.matches(Regex("[0-9a-f]{64}")) &&
                    leaf.matches(Regex("[\\p{L}\\p{N}_.-]{1,48}-$uuid")))
                val parent = File(root.parentFile, "Projects/$owner")
                val directory = File(parent, leaf)
                require(directory.canonicalFile == directory)
                if (operation == "workspace.prepare") {
                    check(parent.mkdirs() || parent.isDirectory)
                    require(parent.canonicalFile == parent)
                    Os.mkdir(directory.path, 448)
                }
                val info = Os.lstat(directory.path)
                check(OsConstants.S_ISDIR(info.st_mode))
                val device = info.st_dev.toString()
                val inode = info.st_ino.toString()
                if (operation == "workspace.prepare") return mapOf("device" to device, "inode" to inode)
                check(text("device") == device && text("inode") == inode)
                check(directory.delete())
                return true
            }
            "begin" -> { val target = file(staging(text("stagingId"))); check(target.parentFile!!.mkdirs() || target.parentFile!!.isDirectory); file(staging(text("stagingId"))); check(target.createNewFile()); return null }
            "append" -> {
                val target = file(staging(text("stagingId"))); check(target.isFile)
                val bytes = Base64.decode(text("data"), Base64.NO_WRAP); require(bytes.size <= 65536 && target.length() + bytes.size <= 128L * 1024 * 1024)
                FileOutputStream(target, true).use { it.write(bytes) }; return null
            }
            "inspect" -> { val target = file(staging(text("stagingId"))); if (target.exists()) RandomAccessFile(target, "rw").use { it.fd.sync() }; return inspect(target) }
            "commit" -> {
                val id = text("stagingId"); val hash = text("digestHex"); require(hash.matches(Regex("[0-9a-f]{64}")))
                val source = file(staging(id)); check(inspect(source)?.get("digestHex") == hash)
                RandomAccessFile(source, "rw").use { it.fd.sync() }
                val key = "objects/${hash.take(2)}/${hash.substring(2, 4)}/$hash.$id"; val target = file(blob(key)); check(target.parentFile!!.mkdirs() || target.parentFile!!.isDirectory); file(blob(key))
                if (target.exists()) { check(inspect(target)?.get("digestHex") == hash); check(source.delete()) }
                else android.system.Os.rename(source.path, target.path)
                var directory = target.parentFile
                while (directory != null && directory.path.startsWith(root.path)) {
                    val descriptor = android.system.Os.open(directory.path, android.system.OsConstants.O_RDONLY, 0)
                    try { android.system.Os.fsync(descriptor) } finally { android.system.Os.close(descriptor) }
                    if (directory == root) break; directory = directory.parentFile
                }
                return key
            }
            "read-open" -> { check(readers.size < 32); val target = file(blob(text("blobKey"))); val reader = RandomAccessFile(target, "r"); val handle = ++sequence; readers[handle] = reader; return mapOf("handle" to handle, "sizeBytes" to reader.length()) }
            "read" -> { val handle = (input["handle"] as Number).toInt(); val reader = readers[handle] ?: error("closed"); val bytes = ByteArray(65536); val count = reader.read(bytes); if (count < 0) { readers.remove(handle)?.close(); return mapOf("done" to true, "data" to "") }; return mapOf("done" to false, "data" to Base64.encodeToString(bytes, 0, count, Base64.NO_WRAP)) }
            "read-close" -> { readers.remove((input["handle"] as Number).toInt())?.close(); return null }
            "delete", "discard" -> { val target = file(if (operation == "delete") blob(text("blobKey")) else staging(text("stagingId"))); check(!target.exists() || target.delete()); return null }
            "info" -> { val target = file(blob(text("blobKey"))); return if (target.isFile) mapOf("sizeBytes" to target.length()) else null }
            "list" -> {
                val kind = text("kind"); require(kind == "staging" || kind == "blobs")
                val after = input["after"] as? String ?: ""; val keys = java.util.TreeSet<String>(); var more = false
                root.walkTopDown().forEach { path ->
                    check(path.canonicalPath == path.absolutePath)
                    if (path.isFile) {
                        val key = path.relativeTo(root).path.replace(File.separatorChar, '/')
                        val candidate = if (kind == "staging" && key.matches(Regex("staging/$uuid\\.part"))) key.removePrefix("staging/").removeSuffix(".part") else if (kind == "blobs" && key.startsWith("objects/")) blob(key) else null
                        if (candidate != null && candidate > after) { keys.add(candidate); if (keys.size > 100) { keys.pollLast(); more = true } }
                    }
                }
                return mapOf("keys" to keys.toList(), "nextCursor" to if (more) keys.last() else null)
            }
            else -> error("invalid")
        }
    }
    @Synchronized fun close() { readers.values.forEach { it.close() }; readers.clear(); disposed = true }
}
