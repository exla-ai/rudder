import Foundation
import UserNotifications

struct IOSNotificationStatus: Sendable {
    let authorized: Bool
    let denied: Bool
    let notDetermined: Bool
    let digestScheduled: Bool
}

/// Local notifications on iOS:
/// - the 9:01 morning digest reminder (`rudder.digest`),
/// Installs the notification delegate so both APNs and the daily reminder can
/// open their destination.
@MainActor
final class DigestReminder: NSObject, UNUserNotificationCenterDelegate {
    static let shared = DigestReminder()
    nonisolated static let identifier = "rudder.digest"
    nonisolated static let categoryNeeds = "rudder.agent.needs"
    nonisolated static let actionOpen = "rudder.action.open"
    /// Typed (or, on the watch, dictated) straight to the agent from the notification.
    nonisolated static let actionReply = "rudder.action.reply"

    /// Set by the app at launch; a tap on a notification opens its target path.
    weak var session: Session?

    func install() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        let openAction = UNNotificationAction(identifier: Self.actionOpen, title: "Open Chat", options: [.foreground])
        let replyAction = UNTextInputNotificationAction(
            identifier: Self.actionReply,
            title: "Reply",
            options: [],
            textInputButtonTitle: "Send",
            textInputPlaceholder: "Message the agent"
        )
        let category = UNNotificationCategory(identifier: Self.categoryNeeds, actions: [replyAction, openAction], intentIdentifiers: [], options: [])
        center.setNotificationCategories([category])
    }

    func status(requestPrompt: Bool = false) async -> IOSNotificationStatus {
        let center = UNUserNotificationCenter.current()
        var settings = await center.notificationSettings()
        if requestPrompt, settings.authorizationStatus == .notDetermined {
            _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
            settings = await center.notificationSettings()
        }
        let pending = await center.pendingNotificationRequests()
        let scheduled = pending.contains { $0.identifier == Self.identifier }
        let authorized = settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional
        return IOSNotificationStatus(
            authorized: authorized,
            denied: settings.authorizationStatus == .denied,
            notDetermined: settings.authorizationStatus == .notDetermined,
            digestScheduled: scheduled
        )
    }

    /// Turns the daily reminder on or off. Returns whether it is now scheduled,
    /// and whether iOS refused (notifications off in Settings).
    func set(enabled: Bool) async -> (enabled: Bool, denied: Bool) {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [Self.identifier])
        guard enabled else { return (false, false) }
        var settings = await center.notificationSettings()
        if settings.authorizationStatus == .notDetermined || settings.alertSetting != .enabled {
            _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
            settings = await center.notificationSettings()
        }
        guard settings.alertSetting == .enabled else { return (false, true) }
        let content = UNMutableNotificationContent()
        content.title = "Your Rudder digest"
        content.body = "What your agents did since yesterday morning, by project."
        content.sound = .default
        content.threadIdentifier = Self.identifier
        var at = DateComponents()
        at.hour = 9
        at.minute = 1
        let request = UNNotificationRequest(
            identifier: Self.identifier,
            content: content,
            trigger: UNCalendarNotificationTrigger(dateMatching: at, repeats: true)
        )
        do {
            try await center.add(request)
            return (true, false)
        } catch {
            return (false, false)
        }
    }

    func isScheduled() async -> Bool {
        let pending = await UNUserNotificationCenter.current().pendingNotificationRequests()
        return pending.contains { $0.identifier == Self.identifier }
    }

    func clear(ids: [String]) {
        guard !ids.isEmpty else { return }
        let center = UNUserNotificationCenter.current()
        center.removeDeliveredNotifications(withIdentifiers: ids)
        center.removePendingNotificationRequests(withIdentifiers: ids.filter { $0 != Self.identifier })
    }

    func clearDeliveredAgentNotifications() {
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
    }

    func post(
        id: String? = nil,
        title: String,
        subtitle: String? = nil,
        body: String,
        path: String?,
        threadId: String? = nil,
        urgent: Bool = false
    ) {
        Task {
            let center = UNUserNotificationCenter.current()
            var settings = await center.notificationSettings()
            if settings.authorizationStatus == .notDetermined {
                _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
                settings = await center.notificationSettings()
            }
            guard settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional else { return }
            let content = UNMutableNotificationContent()
            content.title = String(title.prefix(200))
            if let subtitle, !subtitle.isEmpty {
                content.subtitle = String(subtitle.prefix(120))
            }
            content.body = String(body.prefix(500))
            content.sound = .default
            content.categoryIdentifier = Self.categoryNeeds
            if let threadId, !threadId.isEmpty {
                content.threadIdentifier = threadId
            }
            content.interruptionLevel = urgent ? .timeSensitive : .active
            if let path, path.hasPrefix("/app") {
                content.userInfo = ["path": path]
            }
            let identifier = (id?.isEmpty == false) ? id! : UUID().uuidString
            let request = UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
            try? await center.add(request)
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .list, .sound]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let id = response.notification.request.identifier
        let path = response.notification.request.content.userInfo["path"] as? String
        let notificationId = response.notification.request.content.userInfo["notificationId"] as? String
        if response.actionIdentifier == Self.actionReply, let reply = response as? UNTextInputNotificationResponse {
            // Answered in the background: the app does not open.
            await sendReply(reply.userText, path: path)
            return
        }
        if id == Self.identifier {
            await MainActor.run { self.session?.openDigest() }
        } else {
            await MainActor.run { self.session?.openNotification(path: path, id: notificationId) }
        }
    }

    /// The notification's Reply: the text goes to the agent the notification is about.
    private nonisolated func sendReply(_ text: String, path: String?) async {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let agent = AgentRef(path: path), let token = Keychain.read() else { return }
        let server = await MainActor.run { Session.resolvedServer() }
        do {
            try await RudderClient(server: server, token: token, platform: "ios").send(trimmed, to: agent)
        } catch {
            await MainActor.run {
                self.post(title: "Your reply was not sent", body: error.localizedDescription, path: path)
            }
        }
    }
}
