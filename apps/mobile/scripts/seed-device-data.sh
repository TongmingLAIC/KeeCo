#!/bin/sh
# Puts the system data that confirmedReadsAskThePersonAndReturnBoundedPages expects on a
# dedicated emulator. Usage: ANDROID_SERIAL=emulator-5554 apps/mobile/scripts/seed-device-data.sh
set -eu
serial="${ANDROID_SERIAL:?set ANDROID_SERIAL to a dedicated emulator}"
case "$serial" in emulator-*) ;; *) echo "refusing to seed a device that is not an emulator" >&2; exit 1 ;; esac
sh() { adb -s "$serial" shell "$@"; }

adb -s "$serial" emu sms send 10690000 "KeeCo device test, verification code 482913"
adb -s "$serial" emu sms send 13800138000 "KeeCo device test, see you at 1030"
adb -s "$serial" emu gsm call 13800138000
sleep 2
adb -s "$serial" emu gsm cancel 13800138000
adb -s "$serial" emu geo fix 121.4737 31.2304

sh "content insert --uri content://com.android.contacts/raw_contacts --bind account_type:n: --bind account_name:n:"
contact=$(sh "content query --uri content://com.android.contacts/raw_contacts --projection _id --sort '_id DESC'" | sed -n '1s/.*_id=\([0-9]*\).*/\1/p')
sh "content insert --uri content://com.android.contacts/data --bind raw_contact_id:i:$contact --bind mimetype:s:vnd.android.cursor.item/name --bind data1:s:'KeeCo Test'"
sh "content insert --uri content://com.android.contacts/data --bind raw_contact_id:i:$contact --bind mimetype:s:vnd.android.cursor.item/phone_v2 --bind data1:s:13800138000 --bind data2:i:2"

account="caller_is_syncadapter=true&account_name=keeco-test&account_type=LOCAL"
sh "content insert --uri 'content://com.android.calendar/calendars?$account' --bind account_name:s:keeco-test --bind account_type:s:LOCAL --bind name:s:keeco-test --bind calendar_displayName:s:'KeeCo test' --bind calendar_access_level:i:700 --bind ownerAccount:s:keeco-test --bind visible:i:1 --bind sync_events:i:1"
calendar=$(sh "content query --uri content://com.android.calendar/calendars --projection _id --sort '_id DESC'" | sed -n '1s/.*_id=\([0-9]*\).*/\1/p')
# 2027-01-01T02:00:00Z, one hour.
sh "content insert --uri 'content://com.android.calendar/events?$account' --bind calendar_id:i:$calendar --bind title:s:'KeeCo device test' --bind dtstart:l:1798768800000 --bind dtend:l:1798772400000 --bind eventTimezone:s:UTC"

sh "mkdir -p /sdcard/Pictures && screencap -p /sdcard/Pictures/keeco-device-test.png"
sh "screenrecord --time-limit 2 /sdcard/Movies/keeco-device-test.mp4"
# Two seconds of silence, 8 kHz mono 8-bit PCM.
sh "mkdir -p /sdcard/Music && { printf 'RIFF\244\076\000\000WAVEfmt \020\000\000\000\001\000\001\000\100\037\000\000\100\037\000\000\001\000\010\000data\200\076\000\000'; head -c 16000 /dev/zero; } > /sdcard/Music/keeco-device-test.wav"
sh "mkdir -p /sdcard/Documents/KeeCoFolder/sub && echo 'KeeCo folder note' > /sdcard/Documents/KeeCoFolder/note.txt && echo inner > /sdcard/Documents/KeeCoFolder/sub/inner.txt"

# Only the default messaging app or root may write a multimedia message.
adb -s "$serial" root >/dev/null && adb -s "$serial" wait-for-device
sh "content insert --uri content://mms --bind msg_box:i:1 --bind date:l:$(date +%s) --bind sub:s:'KeeCo mms' --bind m_type:i:132 --bind ct_t:s:application/vnd.wap.multipart.related --bind read:i:1 --bind thread_id:i:1"
mms=$(sh "content query --uri content://mms --projection _id --sort '_id DESC'" | sed -n '1s/.*_id=\([0-9]*\).*/\1/p')
sh "content insert --uri content://mms/$mms/addr --bind address:s:10690000 --bind type:i:137 --bind charset:i:106"
sh "content insert --uri content://mms/$mms/part --bind ct:s:text/plain --bind seq:i:0 --bind text:s:'KeeCo mms body, verification code 771204'"
sh "content insert --uri content://mms/$mms/part --bind ct:s:image/png --bind seq:i:1 --bind name:s:pic.png"
# Instrumented shell commands run as whoever started the run; the notification service refuses root.
adb -s "$serial" unroot >/dev/null && adb -s "$serial" wait-for-device
sh "content call --uri content://media --method scan_volume --arg external_primary" >/dev/null
