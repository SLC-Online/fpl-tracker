// FPL Backtest: a window onto the backtest runner.
//
// The runner (server.mjs) does the work in the background and keeps going
// when this window is closed or the app quits. Opening the app starts the
// runner if it isn't already running, then shows its control page.

import Cocoa
import WebKit

private let info = Bundle.main.infoDictionary ?? [:]
private let trackerDir = (info["FPLTrackerDir"] as? String) ?? "/Users/edbeesley/Projects/fpl-sorted/code/fpl-tracker"
private let node = (info["NodePath"] as? String) ?? "/opt/homebrew/bin/node"
private let port = 18766
private let base = URL(string: "http://127.0.0.1:\(port)")!
private let logPath = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/FPL Backtest.log").path
private let background = NSColor(srgbRed: 0x0c / 255.0, green: 0x12 / 255.0, blue: 0x21 / 255.0, alpha: 1)

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate {
    private var window: NSWindow!
    private var web: WKWebView!
    private var label: NSTextField!
    private var tries = 0

    func applicationDidFinishLaunching(_ note: Notification) {
        buildMenu()
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1240, height: 860),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                          backing: .buffered, defer: false)
        window.title = "FPL Backtest"
        window.titlebarAppearsTransparent = true
        window.backgroundColor = background
        window.minSize = NSSize(width: 820, height: 560)
        window.delegate = self
        window.setFrameAutosaveName("FPLBacktestWindow")
        if !window.setFrameUsingName("FPLBacktestWindow") { window.center() }

        web = WKWebView(frame: window.contentView!.bounds, configuration: WKWebViewConfiguration())
        web.autoresizingMask = [.width, .height]
        web.navigationDelegate = self
        web.setValue(false, forKey: "drawsBackground")
        web.isHidden = true
        window.contentView!.addSubview(web)

        label = NSTextField(labelWithString: "Starting the backtest runner…")
        label.textColor = NSColor(white: 0.75, alpha: 1)
        label.font = .systemFont(ofSize: 14)
        label.alignment = .center
        label.frame = NSRect(x: 0, y: window.contentView!.bounds.midY - 10, width: window.contentView!.bounds.width, height: 22)
        label.autoresizingMask = [.width, .minYMargin, .maxYMargin]
        window.contentView!.addSubview(label)
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        isUp { up in
            if !up { self.launchRunner() }
            self.waitAndLoad()
        }
    }

    /// Is a runner already answering on our port?
    private func isUp(_ done: @escaping (Bool) -> Void) {
        var req = URLRequest(url: base.appendingPathComponent("health"))
        req.timeoutInterval = 1.5
        URLSession.shared.dataTask(with: req) { data, _, _ in
            let ok = data.flatMap { String(data: $0, encoding: .utf8) }?.contains("fpl-backtest") ?? false
            DispatchQueue.main.async { done(ok) }
        }.resume()
    }

    /// Start the runner detached, so it outlives this app.
    private func launchRunner() {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/sh")
        let cmd = "cd '\(trackerDir)' && BACKTEST_NO_PIN=1 nohup '\(node)' scripts/backtest/runner/server.mjs >> '\(logPath)' 2>&1 &"
        p.arguments = ["-c", cmd]
        try? p.run()
        p.waitUntilExit()
    }

    private func waitAndLoad() {
        isUp { up in
            if up {
                self.web.load(URLRequest(url: base))
            } else if self.tries < 60 {
                self.tries += 1
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { self.waitAndLoad() }
            } else {
                self.label.stringValue = "The runner didn't start. Details are in ~/Library/Logs/FPL Backtest.log"
            }
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        label.isHidden = true
        web.isHidden = false
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    private func buildMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem(); main.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Reload", action: #selector(reload), keyEquivalent: "r")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Close window (the run carries on)", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        let editItem = NSMenuItem(); main.addItem(editItem)
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit
        NSApp.mainMenu = main
    }

    @objc private func reload() { web.reload() }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
