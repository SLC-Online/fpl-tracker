# The page calls these through window.FplNative.
-keepclassmembers class com.edbeesley.fplsorted.MainActivity$Bridge {
    @android.webkit.JavascriptInterface <methods>;
}
