import Foundation
import UserNotifications
import WatchKit

/// Agent notifications on the wrist. The iPhone's ("Fix the login bug needs
/// you") come to the watch when the phone is locked; with this app installed
/// they carry its buttons: Reply (dictated, scribbled or a quick reply, sent
/// straight to the agent), Talk (a conversation with Rudder about that agent)
/// and a tap that opens the agent. The category and action ids are the
/// iPhone app's (ios/App/DigestReminder.swift) and the server's
/// (cloud/src/apple-push.ts).
@MainActor
final class WatchNotifications: NSObject, UNUserNotificationCenterDelegate {
    static let shared = WatchNotifications()
    nonisolated static let categoryNeeds = "rudder.agent.needs"
    nonisolated static let actionReply = "rudder.action.reply"
    nonisolated static let actionTalk = "rudder.action.talk"

    func install() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        let reply = UNTextInputNotificationAction(
            identifier: Self.actionReply,
            title: "Reply",
            options: [],
            textInputButtonTitle: "Send",
            textInputPlaceholder: "Message the agent"
        )
        let talk = UNNotificationAction(identifier: Self.actionTalk, title: "Talk to Rudder", options: [.foreground])
        center.setNotificationCategories([
            UNNotificationCategory(identifier: Self.categoryNeeds, actions: [reply, talk], intentIdentifiers: [], options: []),
        ])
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
        let content = response.notification.request.content
        let agent = AgentRef(path: content.userInfo["path"] as? String)
        // The notification says "<agent> needs you" under the project's name.
        let focus = [content.subtitle, content.title].filter { !$0.isEmpty }.joined(separator: ": ")
        switch response.actionIdentifier {
        case Self.actionReply:
            guard let reply = response as? UNTextInputNotificationResponse, let agent else { return }
            await sendReply(reply.userText, to: agent)
        case Self.actionTalk:
            await MainActor.run { WatchRouter.shared.open(.talk(focus: focus.isEmpty ? nil : focus)) }
        default:
            guard let agent else { return }
            await MainActor.run { WatchRouter.shared.open(.agent(agent)) }
        }
    }

    private nonisolated func sendReply(_ text: String, to agent: AgentRef) async {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let client = await MainActor.run(body: { WatchAccount.shared.client }) else { return }
        do {
            try await client.send(trimmed, to: agent)
            await MainActor.run { WKInterfaceDevice.current().play(.success) }
        } catch {
            await MainActor.run { WKInterfaceDevice.current().play(.failure) }
        }
    }
}
