// Synthetic Windows EXE: no application dependencies or user profile access.
#include <windows.h>
#include <stdio.h>
#include <wchar.h>

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE previous, PWSTR args, int show) {
    (void)instance; (void)previous; (void)show;
#ifdef FAIL_START
    return 23;
#endif
    wchar_t event_name[128];
    swprintf_s(event_name,128,L"Local\\CastoriceWishFixture-%lu",GetCurrentProcessId());
    HANDLE event = CreateEventW(NULL,TRUE,FALSE,event_name);
    if (wcsstr(args,L"--hold") == NULL) {
        // Relative to the isolated installation directory supplied by the updater.
        HANDLE marker = CreateFileW(L"fixture-started.txt",GENERIC_WRITE,FILE_SHARE_READ,NULL,CREATE_ALWAYS,0,NULL);
        if (marker != INVALID_HANDLE_VALUE) { DWORD written; char text[80]; int length=sprintf_s(text,80,"synthetic fixture %lu",GetCurrentProcessId()); WriteFile(marker,text,length,&written,NULL); CloseHandle(marker); }
    }
    // Tests release this event. The safety timeout prevents orphan fixtures.
    WaitForSingleObject(event,120000);
    CloseHandle(event);
    return 0;
}
