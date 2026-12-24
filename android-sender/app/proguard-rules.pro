# Keep every data class used in the Retrofit API surface — kotlinx.serialization reads them by
# reflection off the generated serializer, which R8 would otherwise strip the companions off.
-keep class `in`.trackmarg.reminder.data.** { *; }
-keepclassmembers class `in`.trackmarg.reminder.data.** {
    *** Companion;
}
-keepclasseswithmembers class `in`.trackmarg.reminder.data.** {
    kotlinx.serialization.KSerializer serializer(...);
}
