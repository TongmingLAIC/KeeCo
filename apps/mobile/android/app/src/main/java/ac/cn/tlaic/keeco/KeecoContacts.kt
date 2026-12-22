package ac.cn.tlaic.keeco

import android.Manifest
import android.content.ContentProviderOperation
import android.content.ContentUris
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.os.Process
import android.provider.ContactsContract
import android.provider.ContactsContract.CommonDataKinds.Email
import android.provider.ContactsContract.CommonDataKinds.Organization
import android.provider.ContactsContract.CommonDataKinds.Phone
import android.provider.ContactsContract.CommonDataKinds.StructuredName
import android.provider.ContactsContract.Contacts
import android.provider.ContactsContract.Data
import android.provider.ContactsContract.RawContacts
import org.json.JSONObject

internal object KeecoContacts {
    fun picker() = Intent(Intent.ACTION_PICK).setType(Phone.CONTENT_TYPE)

    // The picker grants access to one phone data row. Never turn it into a contacts lookup,
    // even when a separate action already has READ_CONTACTS.
    fun selected(context: Context, picker: Intent, intent: Intent): JSONObject {
        val uri = checkNotNull(intent.data)
        require(uri.scheme == "content" && uri.authority == ContactsContract.AUTHORITY &&
            uri.query == null && uri.fragment == null)
        val parts = uri.pathSegments
        require(parts.dropLast(1) == listOf("data") || parts.dropLast(1) == listOf("data", "phones"))
        val id = parts.last().toLong().also { require(it > 0) }
        val clip = intent.clipData
        require(clip == null || clip.itemCount == 1 && clip.getItemAt(0).uri == uri)
        val temporary = context.checkUriPermission(uri, Process.myPid(), Process.myUid(),
            Intent.FLAG_GRANT_READ_URI_PERMISSION) == PackageManager.PERMISSION_GRANTED
        // Android can omit the redundant URI grant when the app already has READ_CONTACTS.
        // Only accept this exception for a specific system picker, never a third-party result.
        if (!temporary) {
            val target = checkNotNull(picker.component)
            require(picker.action == Intent.ACTION_PICK && picker.type == Phone.CONTENT_TYPE &&
                context.checkSelfPermission(Manifest.permission.READ_CONTACTS) == PackageManager.PERMISSION_GRANTED)
            val flags = context.packageManager.getActivityInfo(target, 0).applicationInfo.flags
            require(flags and (ApplicationInfo.FLAG_SYSTEM or ApplicationInfo.FLAG_UPDATED_SYSTEM_APP) != 0)
        }
        val projection = arrayOf(Data._ID, Data.MIMETYPE, Phone.DISPLAY_NAME, Phone.NUMBER)
        return checkNotNull(context.contentResolver.query(uri, projection, null, null, null)).use {
            check(it.count == 1 && it.moveToFirst() && it.getLong(0) == id && it.getString(1) == Phone.CONTENT_ITEM_TYPE)
            val number = it.getString(3).orEmpty()
            check(number.isNotBlank() && number.length <= 100)
            JSONObject().put("name", it.getString(2).orEmpty().take(500)).put("phoneNumber", number)
        }
    }

    fun create(context: Context, name: String, organization: String?, phones: List<String>, emails: List<String>,
               beforeWrite: () -> Unit): JSONObject {
        val resolver = context.contentResolver
        val operations = arrayListOf(ContentProviderOperation.newInsert(RawContacts.CONTENT_URI)
            .withValue(RawContacts.ACCOUNT_TYPE, null).withValue(RawContacts.ACCOUNT_NAME, null).build())
        val expected = mutableListOf<Pair<String, String>>()
        fun add(kind: String, value: String, type: Int? = null) {
            operations += ContentProviderOperation.newInsert(Data.CONTENT_URI)
                .withValueBackReference(Data.RAW_CONTACT_ID, 0).withValue(Data.MIMETYPE, kind)
                .withValue(Data.DATA1, value).apply { if (type != null) withValue(Data.DATA2, type) }.build()
            expected += kind to value
        }
        add(StructuredName.CONTENT_ITEM_TYPE, name)
        if (organization != null) add(Organization.CONTENT_ITEM_TYPE, organization)
        for (phone in phones) add(Phone.CONTENT_ITEM_TYPE, phone, Phone.TYPE_MOBILE)
        for (email in emails) add(Email.CONTENT_ITEM_TYPE, email, Email.TYPE_OTHER)
        beforeWrite()
        val results = resolver.applyBatch(ContactsContract.AUTHORITY, operations)
        val raw = checkNotNull(results[0].uri)
        val rawId = ContentUris.parseId(raw)
        check(results.size == operations.size)
        val data = arrayOf(Data._ID, Data.MIMETYPE, Data.DATA1)
        val actual = checkNotNull(resolver.query(Data.CONTENT_URI, data,
            Data.RAW_CONTACT_ID + " = ?", arrayOf(rawId.toString()), null)).use { rows ->
            buildMap { while (rows.moveToNext()) put(rows.getLong(0), rows.getString(1) to rows.getString(2)) }
        }
        for ((index, field) in expected.withIndex()) {
            val id = ContentUris.parseId(checkNotNull(results[index + 1].uri))
            check(actual[id] == field)
        }
        return JSONObject().put("ref", reference(context, raw))
    }

    fun reference(context: Context, raw: android.net.Uri): String {
        val resolver = context.contentResolver
        val lookup = checkNotNull(RawContacts.getContactLookupUri(resolver, raw))
        return checkNotNull(resolver.query(lookup, arrayOf(Contacts.LOOKUP_KEY), null, null, null)).use {
            check(it.count == 1 && it.moveToFirst())
            it.getString(0).also { key -> check(key.length in 1..512) }
        }
    }
}
