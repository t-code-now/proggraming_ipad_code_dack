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

// Set when Python fails to start or its server stops, so the screen can say why.
static NSString *gPythonError = nil;

static void PythonFailed(NSString *what) {
    NSString *docs = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
    NSString *log = [NSString stringWithContentsOfFile:[docs stringByAppendingPathComponent:@".pycode-startup.log"]
                                              encoding:NSUTF8StringEncoding error:nil];
    NSString *msg = log.length ? [NSString stringWithFormat:@"%@\n\n%@", what, log] : what;
    NSLog(@"PyCode: %@", msg);
    @synchronized ([NSUserDefaults class]) { gPythonError = msg; }
}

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
    setenv("PYCODE_APPDIR", [[res stringByAppendingPathComponent:@"app"] UTF8String], 1);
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
    if (PyStatus_Exception(status)) { PythonFailed([NSString stringWithFormat:@"Python pre-init failed: %s", status.err_msg ?: "?"]); return; }

    wchar_t *home = Py_DecodeLocale([[res stringByAppendingPathComponent:@"python"] UTF8String], NULL);
    status = PyConfig_SetString(&config, &config.home, home);
    PyMem_RawFree(home);
    if (PyStatus_Exception(status)) { PythonFailed([NSString stringWithFormat:@"Python home failed: %s", status.err_msg ?: "?"]); PyConfig_Clear(&config); return; }

    status = PyConfig_Read(&config);
    if (PyStatus_Exception(status)) { PythonFailed([NSString stringWithFormat:@"Python read failed: %s", status.err_msg ?: "?"]); PyConfig_Clear(&config); return; }

    // The app's own code (Resources/app) is put on sys.path by the start-up script below:
    // since Python 3.11, PyConfig_Read no longer fills module_search_paths, so a path
    // inserted into that list here would replace the standard library's.

    status = Py_InitializeFromConfig(&config);
    PyConfig_Clear(&config);
    if (PyStatus_Exception(status)) { PythonFailed([NSString stringWithFormat:@"Python init failed: %s", status.err_msg ?: "?"]); return; }

    // Any exception, even one while importing, is written to Documents/.pycode-startup.log.
    int rc = PyRun_SimpleString(
        "import os, sys, traceback\n"
        "try:\n"
        "    _d = os.environ['PYCODE_APPDIR']\n"
        "    if _d not in sys.path:\n"
        "        sys.path.insert(0, _d)\n"
        "    import pycode_ios\n"
        "    pycode_ios.main_from_env()\n"
        "except BaseException:\n"
        "    _t = traceback.format_exc()\n"
        "    print(_t, file=sys.stderr)\n"
        "    try:\n"
        "        open(os.path.join(os.environ['PYCODE_DATA'], '.pycode-startup.log'), 'w').write(_t)\n"
        "    except OSError:\n"
        "        pass\n"
        "    raise\n");
    PythonFailed([NSString stringWithFormat:@"The Python server stopped (code %d).", rc]);
}

@interface ViewController : UIViewController <WKNavigationDelegate, WKUIDelegate>
@property (nonatomic, strong) WKWebView *webView;
@property (nonatomic, strong) UILabel *status;
@property (nonatomic, strong) UITextView *errorView;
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
            NSString *failure;
            @synchronized ([NSUserDefaults class]) { failure = gPythonError; }
            if (failure && err) { [self showError:failure]; return; }
            if (!err && [(NSHTTPURLResponse *)resp statusCode] > 0) {
                [self loadApp];
            } else if (++self.attempts < 300) {
                dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.1 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{ [self waitForServer]; });
            } else {
                [self showError:@"Python did not answer within 30 seconds. Close the app and open it again."];
            }
        });
    }] resume];
}

- (void)showError:(NSString *)text {
    self.status.text = @"Python did not start";
    if (self.errorView) { self.errorView.text = text; return; }
    UITextView *tv = [[UITextView alloc] init];
    tv.editable = NO;
    tv.selectable = YES;  // so the error can be copied and sent
    tv.text = text;
    tv.font = [UIFont monospacedSystemFontOfSize:13 weight:UIFontWeightRegular];
    tv.textColor = [UIColor colorWithRed:0.95 green:0.55 blue:0.55 alpha:1];
    tv.backgroundColor = [UIColor colorWithWhite:0.12 alpha:1];
    tv.layer.cornerRadius = 8;
    tv.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:tv];
    UILayoutGuide *g = self.view.safeAreaLayoutGuide;
    [NSLayoutConstraint activateConstraints:@[
        [tv.topAnchor constraintEqualToAnchor:self.status.bottomAnchor constant:16],
        [tv.leadingAnchor constraintEqualToAnchor:g.leadingAnchor constant:24],
        [tv.trailingAnchor constraintEqualToAnchor:g.trailingAnchor constant:-24],
        [tv.bottomAnchor constraintEqualToAnchor:g.bottomAnchor constant:-24],
    ]];
    self.errorView = tv;
}

- (void)loadApp {
    // The app is PyCode Terminal: a terminal on the paired computer (nvim / NvChad).
    // (PyCode itself runs in Safari; /?native=<token> still opens it here, with native Python.)
    NSString *s = [NSString stringWithFormat:@"http://127.0.0.1:%d/terminal.html", kPort];
    NSString *pair = [[NSUserDefaults standardUserDefaults] stringForKey:@"pairlink"];  // CI: pair and self-test the terminal
    if (pair.length)
        s = [s stringByAppendingFormat:@"?selftest=1&pair=%@", [pair stringByAddingPercentEncodingWithAllowedCharacters:[NSCharacterSet alphanumericCharacterSet]]];
    else if ([[NSUserDefaults standardUserDefaults] boolForKey:@"selftest"])
        s = [NSString stringWithFormat:@"http://127.0.0.1:%d/?native=%@&selftest=1", kPort, self.token];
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
