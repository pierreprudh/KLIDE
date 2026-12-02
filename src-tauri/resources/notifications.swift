// Klide's notification helper: a tiny accessory app with its own bundle id,
// name and icon. It asks macOS for permission (the first time, macOS shows
// "Klide would like to send notifications"), posts one notification, and quits.
// Usage: notifier --klide-notification <status-file> <title> <subtitle> <body>
// An empty subtitle is left out.
import Foundation
import UserNotifications

final class Presenter: NSObject, UNUserNotificationCenterDelegate {
    // Show the banner even though this app is technically "running".
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
        done([.banner, .list, .sound])
    }
    // A click relaunches us; there is nothing to do but quit.
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler done: @escaping () -> Void) {
        done()
        exit(0)
    }
}

let presenter = Presenter()
let center = UNUserNotificationCenter.current()
center.delegate = presenter
let args = CommandLine.arguments

func finish(_ status: String, _ code: Int32) -> Never {
    if args.count == 6 { try? status.write(toFile: args[2], atomically: true, encoding: .utf8) }
    exit(code)
}

// Launched by a click on an old notification (no payload): never repost it.
guard args.count == 6, args[1] == "--klide-notification" else {
    DispatchQueue.main.asyncAfter(deadline: .now() + 2) { exit(0) }
    dispatchMain()
}

// A person may take a while to answer the permission prompt.
DispatchQueue.main.asyncAfter(deadline: .now() + 120) { finish("timeout", 1) }

center.requestAuthorization(options: [.alert, .sound]) { granted, error in
    // A refusal (now or earlier) also arrives with an error: report it as one.
    guard granted else { finish("denied", 2) }
    let content = UNMutableNotificationContent()
    content.title = args[3]
    if !args[4].isEmpty { content.subtitle = args[4] }
    content.body = args[5]
    content.sound = .default
    let request = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
    center.add(request) { error in
        if let error { finish("error: \(error.localizedDescription)", 1) }
        finish("posted", 0)
    }
}
dispatchMain()
