import SwiftUI

// Use the property wrapper with standalone swiftc, which lacks the SwiftUI State macro plugin.
typealias ViewState<Value> = SwiftUI.State<Value>

struct ProfileDraft: Equatable {
    var name = ""
    var proxy = ""
    var geoMode = "auto"
    var timezoneId = ""
    var locale = ""
    var windowSize = ""
    var notes = ""
    var makeActive = false

    var validName: Bool {
        name.range(of: #"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}\z"#, options: .regularExpression) != nil
    }

    func arguments(changedFrom original: ProfileDraft? = nil) -> [String] {
        // The list response masks proxy passwords. Only submit an explicitly changed URL.
        let fields: [(String, KeyPath<Self, String>)] = [
            ("--proxy", \.proxy), ("--geo", \.geoMode), ("--tz", \.timezoneId),
            ("--locale", \.locale), ("--window-size", \.windowSize), ("--notes", \.notes),
        ]
        var args: [String] = []
        for (flag, key) in fields {
            let value = self[keyPath: key]
            if value != (original?[keyPath: key] ?? "") {
                args += [flag, value.isEmpty ? "none" : value]
            }
        }
        return args
    }
}

struct ProfileEditorSheet: View {
    enum Mode: Hashable, Identifiable {
        case create, edit(String), clone(String)
        var id: Self { self }
        var title: String {
            switch self {
            case .create: return "Create Profile"
            case .edit: return "Edit Profile"
            case .clone(let source): return "Clone “\(source)”"
            }
        }
    }

    @ObservedObject var store: AppStore
    let mode: Mode
    @Environment(\.dismiss) private var dismiss
    @ViewState private var draft = ProfileDraft()
    @ViewState private var original: ProfileDraft?
    @ViewState private var includeSecrets = false

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(mode.title).font(.headline)
            if case .edit(let name) = mode,
               store.profiles.contains(where: { $0.name == name && $0.running }) {
                Label("Restart required for changes to take effect", systemImage: "info.circle")
                    .foregroundColor(.secondary)
            }
            Form {
                if case .edit(let name) = mode {
                    LabeledContent("Name", value: name)
                } else {
                    TextField("Name", text: $draft.name)
                    if !draft.name.isEmpty && !draft.validName {
                        Text("Use 1–48 letters (A–Z), digits, dots, underscores or hyphens. Start with a letter or digit.")
                            .font(.caption).foregroundColor(.red).fixedSize(horizontal: false, vertical: true)
                    }
                }
                if case .clone = mode {
                    Toggle("Also copy saved passwords, passkeys and proxy credentials", isOn: $includeSecrets)
                        .toggleStyle(.checkbox)
                } else {
                    TextField("Proxy", text: $draft.proxy, prompt: Text("Proxy URL"))
                    Picker("Geo", selection: $draft.geoMode) {
                        Text("Auto").tag("auto")
                        Text("Manual").tag("manual")
                        Text("Off").tag("off")
                    }
                    .pickerStyle(.segmented)
                    TextField("Time zone", text: $draft.timezoneId, prompt: Text("Asia/Tokyo"))
                        .disabled(draft.geoMode != "manual")
                    TextField("Locale", text: $draft.locale, prompt: Text("en-US"))
                    TextField("Window size", text: $draft.windowSize, prompt: Text("1440x900"))
                    TextField("Notes", text: $draft.notes)
                    if mode == .create {
                        Toggle("Set as active default", isOn: $draft.makeActive)
                    }
                }
            }
            .disabled(isLoading)
            HStack {
                if isLoading { ProgressView().controlSize(.small) }
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                Button("Save", action: save)
                    .keyboardShortcut(.defaultAction)
                    .disabled(isLoading || !draft.validName || store.busyAction != nil)
            }
        }
        .padding(20)
        .frame(width: 456)
        .task {
            guard case .edit(let name) = mode, original == nil else { return }
            let loaded = await store.loadProfileDraft(name)
            guard !Task.isCancelled else { return }
            guard let loaded else { dismiss(); return }
            original = loaded
            draft = loaded
        }
    }

    private var isLoading: Bool {
        if case .edit = mode { return original == nil }
        return false
    }

    private func save() {
        if draft.geoMode != "manual" { draft.timezoneId = original?.timezoneId ?? "" }
        switch mode {
        case .create:
            store.createProfile(draft)
        case .edit(let name):
            guard let original else { return }
            store.updateProfile(name, draft: draft, original: original)
        case .clone(let source):
            store.cloneProfile(source: source, destination: draft.name, includeSecrets: includeSecrets)
        }
        dismiss()
    }
}

struct ProfileActions: View {
    @ObservedObject var store: AppStore
    let profile: ProfileLiveState
    @Binding var editor: ProfileEditorSheet.Mode?
    @Binding var deletion: String?

    var body: some View {
        let name = profile.name
        Group {
            Button("Edit…") { editor = .edit(name) }
            Button("Clone…") { editor = .clone(name) }
            Button("Delete…", role: .destructive) { deletion = name }
            Divider()
            // A standby daemon may be alive while Chrome sleeps: offer Wake until the browser runs.
            if !profile.browserRunning {
                Button("Wake / Start") { store.wakeProfile(name) }
            }
            if profile.running {
                Button("Stop") { store.stopProfile(name) }
            }
            Button("Set Active Default") { store.setActiveDefault(name) }
                .disabled(profile.isActiveDefault)
        }
        .disabled(store.busyAction != nil)
    }
}
