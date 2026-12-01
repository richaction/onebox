#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>

// An isolated, silent WebView reads the media selected by the official embed.
// It has no Tauri bridge, persistent website data or access to local documents.
@interface OBPublicPlayer : NSObject <WKNavigationDelegate>
@property (nonatomic, strong) WKWebView *view;
@property (atomic, copy) NSString *result;
@property (nonatomic) BOOL closed;
@property (nonatomic, copy) NSURL *page;
@end

@implementation OBPublicPlayer
- (void)start {
    if (self.closed) return;
    [NSApplication sharedApplication];
    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    config.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
    config.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeAll;
    self.view = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 720, 480) configuration:config];
    self.view.navigationDelegate = self;
    [self.view loadRequest:[NSURLRequest requestWithURL:self.page]];
}
- (void)webView:(WKWebView *)view decidePolicyForNavigationAction:(WKNavigationAction *)action
    decisionHandler:(void (^)(WKNavigationActionPolicy))done {
    BOOL allowed = action.targetFrame && (!action.targetFrame.mainFrame || [action.request.URL isEqual:self.page]);
    done(allowed ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}
- (void)webView:(WKWebView *)view didFinishNavigation:(WKNavigation *)navigation {
    [self readMedia];
}
- (void)webView:(WKWebView *)view didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    self.result = @"";
}
- (void)readMedia {
    if (self.closed) return;
    NSString *js = @"(()=>{const v=document.querySelector('video'); const media=v?.currentSrc || v?.src;"
                    "if (!media?.startsWith('https://')) return null;"
                    "return JSON.stringify({media,title:document.querySelector('.video-desc')?.textContent?.trim(),cover:v.poster})})()";
    [self.view evaluateJavaScript:js completionHandler:^(id value, NSError *error) {
        if (self.closed) return;
        if (!error && [value isKindOfClass:NSString.class] && [value length]) {
            self.result = value;
        } else {
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 350 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{ [self readMedia]; });
        }
    }];
}
- (void)close {
    self.closed = YES;
    self.view.navigationDelegate = nil;
    [self.view stopLoading];
    self.view = nil;
}
@end

// The synchronous Rust caller owns the cancellation context. Only this thread
// consults it; pending WebKit callbacks retain the Objective-C session instead.
char *ob_resolve_public_player(const char *url, bool (*cancelled)(void *), void *context) {
    @autoreleasepool {
        OBPublicPlayer *player = [[OBPublicPlayer alloc] init];
        player.page = [NSURL URLWithString:[NSString stringWithUTF8String:url]];
        BOOL main = NSThread.isMainThread;
        if (main) [player start];
        else dispatch_async(dispatch_get_main_queue(), ^{ [player start]; });
        NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:18];
        while (!player.result && !cancelled(context) && deadline.timeIntervalSinceNow > 0) {
            @autoreleasepool {
                if (main) [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:.1]];
                else [NSThread sleepForTimeInterval:.1];
            }
        }
        NSString *result = player.result;
        if (main) [player close];
        else dispatch_async(dispatch_get_main_queue(), ^{ [player close]; });
        return result.length ? strdup(result.UTF8String) : NULL;
    }
}
void ob_free_player_result(char *result) { free(result); }
