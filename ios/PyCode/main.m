// PyCode for iPad — native shell.
//
// Starts an embedded CPython (Python.xcframework from BeeWare's Python-Apple-support) on a
// background thread. Python serves the PyCode web interface from the app bundle on
// http://127.0.0.1:8765 and runs code natively; a full-screen WKWebView shows the interface.
// Projects are mirrored to Documents/PyCodeProjects, which is visible in the Files app.

#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>
#import <Security/Security.h>
#include <Python/Python.h>

static const int kPort = 8765;

static NSString *AppToken(void) {
    NSUserDefaults *d = [NSUserDefaults standardUserDefaults];
    NSString *t = [d stringForKey:@"pycode.token"];
    if (!t.length) {
        NSMutableData *bytes = [NSMutableData dataWithLength:24];
        if (SecRandomCopyBytes(kSecRandomDefault, 24, bytes.mutableBytes) != errSecSuccess) {
            t = [[NSUUID UUID] UUIDString];
        } else {
            t = [[bytes base64EncodedStringWithOptions:0] stringByReplacingOccurrencesOfString:@"/" withString:@"_"];
            t = [[t stringByReplacingOccurrencesOfString:@"+" withString:@"-"] stringByReplacingOccurrencesOfString:@"=" withString:@""];
        }
        [d setObject:t forKey:@"pycode.token"];
    }
    return t;
}

static void RunPython(NSString *token) {
    NSString *res = [[NSBundle mainBundle] resourcePath];
    NSString *docs = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
    setenv("PYCODE_WEBROOT", [[res stringByAppendingPathComponent:@"web"] UTF8String], 1);
    setenv("PYCODE_DATA", [docs UTF8String], 1);
    setenv("PYCODE_TOKEN", [token UTF8String], 1);
    setenv("PYCODE_PORT", [[NSString stringWithFormat:@"%d", kPort] UTF8String], 1);
    setenv("NO_COLOR", "1", 1);
    setenv("PYTHON_COLORS", "0", 1);

    PyPreConfig preconfig;
    PyConfig config;
    PyStatus status;
    PyPreConfig_InitIsolatedConfig(&preconfig);
    PyConfig_InitIsolatedConfig(&config);
    preconfig.utf8_mode = 1;
    config.buffered_stdio = 0;
    config.write_bytecode = 0;
    config.install_signal_handlers = 0;
    config.use_system_logger = 1;

    status = Py_PreInitialize(&preconfig);
    if (PyStatus_Exception(status)) { NSLog(@"PyCode: pre-init failed: %s", status.err_msg); return; }

    wchar_t *home = Py_DecodeLocale([[res stringByAppendingPathComponent:@"python"] UTF8String], NULL);
    status = PyConfig_SetString(&config, &config.home, home);
    PyMem_RawFree(home);
    if (PyStatus_Exception(status)) { NSLog(@"PyCode: home failed: %s", status.err_msg); PyConfig_Clear(&config); return; }

    status = PyConfig_Read(&config);
    if (PyStatus_Exception(status)) { NSLog(@"PyCode: read failed: %s", status.err_msg); PyConfig_Clear(&config); return; }

    wchar_t *app = Py_DecodeLocale([[res stringByAppendingPathComponent:@"app"] UTF8String], NULL);
    status = PyWideStringList_Insert(&config.module_search_paths, 0, app);
    PyMem_RawFree(app);
    if (PyStatus_Exception(status)) { NSLog(@"PyCode: path failed: %s", status.err_msg); PyConfig_Clear(&config); return; }

    status = Py_InitializeFromConfig(&config);
    PyConfig_Clear(&config);
    if (PyStatus_Exception(status)) { NSLog(@"PyCode: init failed: %s", status.err_msg); return; }

    int rc = PyRun_SimpleString("import pycode_ios\npycode_ios.main_from_env()\n");
    NSLog(@"PyCode: Python server exited (%d)", rc);
}

@interface ViewController : UIViewController <WKNavigationDelegate, WKUIDelegate>
@property (nonatomic, strong) WKWebView *webView;
@property (nonatomic, strong) UILabel *status;
@property (nonatomic, copy) NSString *token;
@property (nonatomic) NSInteger attempts;
@end

@implementation ViewController

- (void)viewDidLoad {
    [super viewDidLoad];
    UIColor *bg = [UIColor colorWithRed:0.094 green:0.094 blue:0.094 alpha:1];
    self.view.backgroundColor = bg;

    WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
    cfg.websiteDataStore = [WKWebsiteDataStore defaultDataStore];  // persistent: your files live here
    cfg.allowsInlineMediaPlayback = YES;
    cfg.preferences.javaScriptCanOpenWindowsAutomatically = YES;
    if (@available(iOS 14.0, *)) cfg.defaultWebpagePreferences.allowsContentJavaScript = YES;

    self.webView = [[WKWebView alloc] initWithFrame:self.view.bounds configuration:cfg];
    self.webView.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    self.webView.navigationDelegate = self;
    self.webView.UIDelegate = self;
    self.webView.opaque = NO;
    self.webView.backgroundColor = bg;
    self.webView.scrollView.backgroundColor = bg;
    self.webView.scrollView.bounces = NO;
    self.webView.scrollView.contentInsetAdjustmentBehavior = UIScrollViewContentInsetAdjustmentNever;
    if (@available(iOS 16.4, *)) self.webView.inspectable = YES;  // Safari ▸ Develop on a Mac, for debugging
    [self.view addSubview:self.webView];

    self.status = [[UILabel alloc] init];
    self.status.text = @"Starting Python…";
    self.status.textColor = [UIColor colorWithWhite:0.6 alpha:1];
    self.status.font = [UIFont systemFontOfSize:15];
    self.status.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:self.status];
    [NSLayoutConstraint activateConstraints:@[
        [self.status.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [self.status.centerYAnchor constraintEqualToAnchor:self.view.centerYAnchor],
    ]];

    self.token = AppToken();
    NSString *token = self.token;
    NSThread *py = [[NSThread alloc] initWithBlock:^{ RunPython(token); }];
    py.stackSize = 16 * 1024 * 1024;  // deep recursion in user code needs a big stack
    py.name = @"python";
    [py start];
    [self waitForServer];
}

- (void)waitForServer {
    NSURL *url = [NSURL URLWithString:[NSString stringWithFormat:@"http://127.0.0.1:%d/", kPort]];
    NSURLRequest *req = [NSURLRequest requestWithURL:url cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:2];
    [[[NSURLSession sharedSession] dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *resp, NSError *err) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (!err && [(NSHTTPURLResponse *)resp statusCode] > 0) {
                [self loadApp];
            } else if (++self.attempts < 300) {
                dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.1 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{ [self waitForServer]; });
            } else {
                self.status.text = @"Python did not start. Close the app and open it again.";
            }
        });
    }] resume];
}

- (void)loadApp {
    NSString *s = [NSString stringWithFormat:@"http://127.0.0.1:%d/?native=%@", kPort, self.token];
    [self.webView loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:s]]];
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    self.status.hidden = YES;
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
    [self loadApp];  // reload if iOS killed the web content process (memory pressure)
}

// Links to other sites open in Safari; the app itself stays on 127.0.0.1.
- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)action decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    NSURL *url = action.request.URL;
    BOOL local = [url.host isEqualToString:@"127.0.0.1"] || [url.scheme isEqualToString:@"about"] || [url.scheme isEqualToString:@"blob"] || [url.scheme isEqualToString:@"data"];
    if (!local && action.targetFrame.isMainFrame) {
        [[UIApplication sharedApplication] openURL:url options:@{} completionHandler:nil];
        decisionHandler(WKNavigationActionPolicyCancel);
        return;
    }
    decisionHandler(WKNavigationActionPolicyAllow);
}

- (WKWebView *)webView:(WKWebView *)webView createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)windowFeatures {
    if (action.request.URL) [[UIApplication sharedApplication] openURL:action.request.URL options:@{} completionHandler:nil];
    return nil;
}

// alert() / confirm() / prompt() from the page
- (void)webView:(WKWebView *)webView runJavaScriptAlertPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(void))completionHandler {
    UIAlertController *a = [UIAlertController alertControllerWithTitle:nil message:message preferredStyle:UIAlertControllerStyleAlert];
    [a addAction:[UIAlertAction actionWithTitle:@"OK" style:UIAlertActionStyleDefault handler:^(UIAlertAction *x) { completionHandler(); }]];
    [self presentViewController:a animated:YES completion:nil];
}

- (void)webView:(WKWebView *)webView runJavaScriptConfirmPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(BOOL))completionHandler {
    UIAlertController *a = [UIAlertController alertControllerWithTitle:nil message:message preferredStyle:UIAlertControllerStyleAlert];
    [a addAction:[UIAlertAction actionWithTitle:@"Cancel" style:UIAlertActionStyleCancel handler:^(UIAlertAction *x) { completionHandler(NO); }]];
    [a addAction:[UIAlertAction actionWithTitle:@"OK" style:UIAlertActionStyleDefault handler:^(UIAlertAction *x) { completionHandler(YES); }]];
    [self presentViewController:a animated:YES completion:nil];
}

- (BOOL)prefersStatusBarHidden { return YES; }
- (BOOL)prefersHomeIndicatorAutoHidden { return YES; }
- (UIRectEdge)preferredScreenEdgesDeferringSystemGestures { return UIRectEdgeAll; }

@end

@interface AppDelegate : UIResponder <UIApplicationDelegate>
@property (nonatomic, strong) UIWindow *window;
@end

@implementation AppDelegate
- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)launchOptions {
    self.window = [[UIWindow alloc] initWithFrame:[[UIScreen mainScreen] bounds]];
    self.window.rootViewController = [[ViewController alloc] init];
    self.window.overrideUserInterfaceStyle = UIUserInterfaceStyleDark;
    [self.window makeKeyAndVisible];
    return YES;
}
@end

int main(int argc, char *argv[]) {
    @autoreleasepool {
        return UIApplicationMain(argc, argv, nil, NSStringFromClass([AppDelegate class]));
    }
}
